/**
 * Switches a site between WordPress versions, and refreshes a moving tag in place.
 *
 * A switch is local to this machine. The override lives in the site's state
 * directory, never in the repo, so everyone else's checkout keeps running the
 * configured version.
 *
 * Going back must not lose work, and an older core can't undo a database
 * upgrade. So the configured version always runs against the site's own
 * database and core volume, and a switch writes to neither: any other version
 * runs against a copy of the database and a core volume of its own. Uploads and
 * the repo's code are bind mounts that every version shares.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { coreVolume, MYSQL_PASSWORD, MYSQL_USER, siteDir, STATE_DIR, writeCompose } from './compose.mjs';
import { capture, isRunning, waitFor } from './docker.mjs';
import { MYSQL_CONTAINER } from './services.mjs';

export const TRUNK = 'trunk';

// Versions `--previous` can step back through.
const HISTORY = 5;

// Refreshes whose database dump and core backup are kept, per site.
const KEEP_SNAPSHOTS = 3;

// Probed only to explain a missing tag.
const PHP_VERSIONS = [ '7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5' ];

const VERSION_PHP = 'include $argv[1]; echo $wp_version, " ", $wp_db_version;';

// Fills a new core volume: core first, then the current volume's wp-content
// over it, so plugins and languages installed by wp-cli come along. The
// current wp-config.php comes too: the image writes a new one with new salts,
// which would log everyone out.
const PREPARE_VOLUME = String.raw`
set -e
if [ "$1" = trunk ]; then
	wp core download --version=nightly --skip-content --path=/tmp/wp --allow-root --quiet
	src=/tmp/wp
else
	src=/usr/src/wordpress
fi
cp -a "$src/." /to/
cp -a /from/wp-content/. /to/wp-content/
for file in wp-config.php .htaccess; do
	if [ -f "/from/$file" ]; then cp -a "/from/$file" /to/; fi
done
chown -R 33:33 /to
`;

// Replaces core in a volume, leaving wp-content, wp-config.php and .htaccess.
// Exits 3, having changed nothing, when the new core is the version already
// there. The nightly downloads before anything is removed, so a failed
// download changes nothing either.
const REPLACE_CORE = String.raw`
set -e
cd /var/www/html
if [ "$1" = trunk ]; then
	wp core download --version=nightly --skip-content --path=/tmp/wp --allow-root --quiet
	src=/tmp/wp
else
	src=/usr/src/wordpress
fi
version() { sed -n "s/^\$wp_version = '\(.*\)';/\1/p" "$1/wp-includes/version.php"; }
if [ "$(version "$src")" = "$(version .)" ]; then exit 3; fi
find . -mindepth 1 -maxdepth 1 ! -name wp-content ! -name wp-config.php ! -name .htaccess -exec rm -rf {} +
for entry in "$src"/* "$src"/.[!.]*; do
	[ -e "$entry" ] || continue
	case "$(basename "$entry")" in wp-content|.htaccess) continue ;; esac
	cp -a "$entry" .
done
find . -mindepth 1 -maxdepth 1 ! -name wp-content -exec chown -R 33:33 {} +
`;

const RESTORE_CORE = String.raw`
set -e
cd /var/www/html
find . -mindepth 1 -maxdepth 1 ! -name wp-content ! -name wp-config.php -exec rm -rf {} +
tar -xzf -
`;

/**
 * Returns the path of a site's switch state.
 *
 * @param {string} slug Site slug.
 * @return {string} Absolute path.
 */
function stateFile( slug ) {
	return path.join( siteDir( slug ), 'core.json' );
}

/**
 * Reads a site's switch state.
 *
 * @param {string} slug Site slug.
 * @return {Object} { version, configured, previous, copies }, any of them absent.
 */
export function readState( slug ) {
	const file = stateFile( slug );

	if ( ! fs.existsSync( file ) ) {
		return {};
	}

	try {
		return JSON.parse( fs.readFileSync( file, 'utf8' ) );
	} catch ( error ) {
		throw new Error( `${ file } is not valid JSON: ${ error.message }` );
	}
}

/**
 * Writes a site's switch state.
 *
 * @param {string} slug  Site slug.
 * @param {Object} state State to write.
 */
function writeState( slug, state ) {
	fs.mkdirSync( siteDir( slug ), { recursive: true } );
	fs.writeFileSync( stateFile( slug ), JSON.stringify( state, null, 2 ) + '\n' );
}

/**
 * Names the database a switched-to version runs against.
 *
 * MariaDB names hold at most 64 characters and no dots. A name past the limit
 * keeps a hash of the whole, so two long versions can't share a copy.
 *
 * @param {string} slug    Site slug.
 * @param {string} version WordPress version.
 * @return {string} Database name.
 */
export function copyDatabase( slug, version ) {
	const name = `${ slug }__${ version.toLowerCase().replace( /[^a-z0-9_]/g, '_' ) }`;

	if ( name.length <= 64 ) {
		return name;
	}

	return `${ name.slice( 0, 55 ) }_${ createHash( 'sha256' ).update( name ).digest( 'hex' ).slice( 0, 8 ) }`;
}

/**
 * Returns the Docker name of a site's core volume, with compose's project prefix.
 *
 * @param {Object} site Resolved site.
 * @return {string} Volume name.
 */
function volumeName( site ) {
	return `hp-site-${ site.slug }_${ coreVolume( site ) }`;
}

/**
 * Resolves a site as it runs at a given WordPress version.
 *
 * @param {Object} site    Site as configured.
 * @param {string} version WordPress version.
 * @return {Object} Resolved site.
 */
function atVersion( site, version ) {
	const configured = version === site.wordpress;

	return {
		...site,
		wordpress: version,
		database: configured ? site.database : copyDatabase( site.slug, version ),
		// No image carries trunk. It runs on the latest release's PHP and
		// Apache, with the nightly downloaded into its volume.
		image:
			version === TRUNK
				? `wordpress:php${ site.php }-apache`
				: `wordpress:${ version }-php${ site.php }-apache`,
		configured: site.wordpress,
		override: configured ? null : version,
	};
}

/**
 * Resolves a site at the version it is switched to, if any.
 *
 * An override that names the configured version has nothing left to override,
 * so the site runs against its own database again.
 *
 * @param {Object} site Site as configured.
 * @return {Object} Site as it should run.
 */
function effective( site ) {
	if ( site.core ) {
		return site;
	}

	const { version } = readState( site.slug );

	return version && version !== site.wordpress ? atVersion( site, version ) : site;
}

/**
 * Applies a site's local version override, if it has one, before it starts.
 *
 * @param {Object} site Site as configured.
 * @return {Object} Site as it should run.
 */
export function withOverride( site ) {
	const next = effective( site );

	// The image would fill a missing volume with its own release, and the site
	// would claim to be trunk.
	if ( next.override === TRUNK && ! volumeExists( volumeName( next ) ) ) {
		throw new Error(
			`${ site.slug } is switched to trunk, but its trunk core volume is gone.\n` +
				`Run \`happyprime-env core switch --reset ${ site.slug }\`, then switch to trunk again.`
		);
	}

	return next;
}

/**
 * Lists the database copies a site's switches have made.
 *
 * @param {string} slug Site slug.
 * @return {string[]} Database names.
 */
export function copyDatabases( slug ) {
	return Object.values( readState( slug ).copies ?? {} ).map( ( copy ) => copy.database );
}

/**
 * Lists the core volumes of configured versions that a switch has set aside.
 *
 * No container uses one while its site is switched, so prune would take it,
 * and with it every plugin wp-cli installed there.
 *
 * @return {string[]} Volume names.
 */
export function setAsideVolumes() {
	const dir = path.join( STATE_DIR, 'sites' );

	if ( ! fs.existsSync( dir ) ) {
		return [];
	}

	return fs.readdirSync( dir ).flatMap( ( slug ) => {
		let state;
		try {
			state = readState( slug );
		} catch {
			return [];
		}

		return state.version && state.configured
			? [ volumeName( { slug, wordpress: state.configured } ) ]
			: [];
	} );
}

/**
 * Runs a command and captures its output without blocking.
 *
 * @param {string}   command Command to run.
 * @param {string[]} args    Arguments.
 * @return {Promise<number>} Exit code.
 */
function exitCode( command, args ) {
	return new Promise( ( resolve ) => {
		const child = spawn( command, args, { stdio: 'ignore' } );
		child.on( 'error', () => resolve( 1 ) );
		child.on( 'close', ( code ) => resolve( code ?? 1 ) );
	} );
}

/**
 * Runs a shell script in a throwaway container as root.
 *
 * @param {string}   image   Image to run.
 * @param {string[]} volumes `-v` values.
 * @param {string}   script  Shell script.
 * @param {string[]} args    Script arguments, from $1.
 * @param {Object}   options Extra spawn options, e.g. stdio.
 * @return {Object} { code, stdout, stderr }
 */
function inContainer( image, volumes, script, args = [], options = {} ) {
	return capture(
		'docker',
		[
			'run',
			'--rm',
			'-i',
			'--user',
			'0',
			...volumes.flatMap( ( volume ) => [ '-v', volume ] ),
			'--entrypoint',
			'sh',
			image,
			'-c',
			script,
			'sh',
			...args,
		],
		options
	);
}

/**
 * Checks whether a Docker volume exists.
 *
 * @param {string} name Volume name.
 * @return {boolean} True when it exists.
 */
function volumeExists( name ) {
	return capture( 'docker', [ 'volume', 'inspect', name ] ).code === 0;
}

/**
 * Creates a site's core volume.
 *
 * It carries compose's labels so that `up` takes it as its own rather than
 * warning that something else created it.
 *
 * @param {Object} site Resolved site.
 */
function createVolume( site ) {
	const result = capture( 'docker', [
		'volume',
		'create',
		'--label',
		`com.docker.compose.project=hp-site-${ site.slug }`,
		'--label',
		`com.docker.compose.volume=${ coreVolume( site ) }`,
		volumeName( site ),
	] );

	if ( result.code !== 0 ) {
		throw new Error( `Could not create ${ volumeName( site ) }: ${ result.stderr }` );
	}
}

/**
 * Removes a Docker volume, ignoring one that is already gone.
 *
 * @param {string} name Volume name.
 */
function removeVolume( name ) {
	capture( 'docker', [ 'volume', 'rm', '-f', name ] );
}

/**
 * Runs SQL against the shared MariaDB.
 *
 * @param {string} sql SQL to run.
 * @return {Object} { code, stdout, stderr }
 */
function query( sql ) {
	return capture( 'docker', [
		'exec',
		MYSQL_CONTAINER,
		'mariadb',
		`-u${ MYSQL_USER }`,
		`-p${ MYSQL_PASSWORD }`,
		'-e',
		sql,
	] );
}

/**
 * Checks whether a database exists.
 *
 * @param {string} name Database name.
 * @return {boolean} True when it exists.
 */
function databaseExists( name ) {
	return query( `USE \`${ name }\`` ).code === 0;
}

/**
 * Drops a database if it exists.
 *
 * @param {string} name Database name.
 */
function dropDatabase( name ) {
	query( `DROP DATABASE IF EXISTS \`${ name }\`` );
}

/**
 * Replaces one database with a copy of another.
 *
 * @param {string} from Source database.
 * @param {string} to   Database to replace.
 */
function cloneDatabase( from, to ) {
	const created = query( `DROP DATABASE IF EXISTS \`${ to }\`; CREATE DATABASE \`${ to }\`` );

	if ( created.code !== 0 ) {
		throw new Error( `Could not create database ${ to }: ${ created.stderr }` );
	}

	const copied = capture( 'docker', [
		'exec',
		MYSQL_CONTAINER,
		'bash',
		'-o',
		'pipefail',
		'-c',
		'mariadb-dump -u"$0" -p"$1" --single-transaction --routines --triggers --events "$2" | mariadb -u"$0" -p"$1" "$3"',
		MYSQL_USER,
		MYSQL_PASSWORD,
		from,
		to,
	] );

	if ( copied.code !== 0 ) {
		dropDatabase( to );
		throw new Error( `Could not copy database ${ from } to ${ to }: ${ copied.stderr }` );
	}
}

/**
 * Dumps a database to a file.
 *
 * @param {string} name Database name.
 * @param {string} file Path to write.
 */
function dumpDatabase( name, file ) {
	const fd = fs.openSync( file, 'w' );

	try {
		const result = capture(
			'docker',
			[
				'exec',
				MYSQL_CONTAINER,
				'mariadb-dump',
				`-u${ MYSQL_USER }`,
				`-p${ MYSQL_PASSWORD }`,
				'--single-transaction',
				'--routines',
				'--triggers',
				'--events',
				name,
			],
			{ stdio: [ 'ignore', fd, 'pipe' ] }
		);

		if ( result.code !== 0 ) {
			throw new Error( `Could not dump database ${ name }: ${ result.stderr }` );
		}
	} finally {
		fs.closeSync( fd );
	}
}

/**
 * Replaces a database with the contents of a dump.
 *
 * @param {string} name Database name.
 * @param {string} file Dump to load.
 */
function restoreDatabase( name, file ) {
	const created = query( `DROP DATABASE IF EXISTS \`${ name }\`; CREATE DATABASE \`${ name }\`` );

	if ( created.code !== 0 ) {
		throw new Error( `Could not recreate database ${ name }: ${ created.stderr }` );
	}

	const fd = fs.openSync( file, 'r' );

	try {
		const result = capture(
			'docker',
			[ 'exec', '-i', MYSQL_CONTAINER, 'mariadb', `-u${ MYSQL_USER }`, `-p${ MYSQL_PASSWORD }`, name ],
			{ stdio: [ fd, 'pipe', 'pipe' ] }
		);

		if ( result.code !== 0 ) {
			throw new Error( `Could not load ${ file } into ${ name }: ${ result.stderr }` );
		}
	} finally {
		fs.closeSync( fd );
	}
}

/**
 * Parses the output of VERSION_PHP.
 *
 * @param {Object} result Captured result.
 * @return {Object|null} { version, db }, or null.
 */
function parseVersion( result ) {
	const [ version, db ] = result.stdout.split( ' ' );
	return result.code === 0 && version ? { version, db } : null;
}

/**
 * Reads the WordPress version a site is running, or would run on its next start.
 *
 * @param {Object} site Resolved site.
 * @return {Object|null} { version, db }, or null when there is no core to read.
 */
function siteVersion( site ) {
	const container = `hp-site-${ site.slug }`;

	if ( isRunning( container ) ) {
		return parseVersion(
			capture( 'docker', [
				'exec',
				container,
				'php',
				'-r',
				VERSION_PHP,
				'/var/www/html/wp-includes/version.php',
			] )
		);
	}

	return volumeVersion( volumeName( site ), site.image ?? defaultImage( site ) );
}

/**
 * Reads the WordPress version in a core volume.
 *
 * @param {string} volume Volume name.
 * @param {string} image  Image with PHP, already pulled.
 * @return {Object|null} { version, db }, or null.
 */
function volumeVersion( volume, image ) {
	if ( ! volumeExists( volume ) ) {
		return null;
	}

	return parseVersion(
		capture( 'docker', [
			'run',
			'--rm',
			'--pull',
			'never',
			'-v',
			`${ volume }:/v:ro`,
			'--entrypoint',
			'php',
			image,
			'-r',
			VERSION_PHP,
			'/v/wp-includes/version.php',
		] )
	);
}

/**
 * Reads the WordPress version an image carries.
 *
 * @param {string} image Image name, already pulled.
 * @return {Object|null} { version, db }, or null.
 */
function imageVersion( image ) {
	return parseVersion(
		capture( 'docker', [
			'run',
			'--rm',
			'--pull',
			'never',
			'--entrypoint',
			'php',
			image,
			'-r',
			VERSION_PHP,
			'/usr/src/wordpress/wp-includes/version.php',
		] )
	);
}

/**
 * Names the image a configured site runs.
 *
 * @param {Object} site Resolved site.
 * @return {string} Image name.
 */
function defaultImage( site ) {
	return `wordpress:${ site.wordpress }-php${ site.php }-apache`;
}

/**
 * Pulls an image, and explains a tag that doesn't exist.
 *
 * Offline, an image already on the machine is good enough.
 *
 * @param {Object}   site Site at the version being pulled.
 * @param {Function} log  Logger.
 * @return {Promise<void>}
 */
async function pullImage( site, log ) {
	log( `  pulling ${ site.image }…` );

	const result = capture( 'docker', [ 'pull', '-q', site.image ] );

	if ( result.code === 0 ) {
		return;
	}

	if ( ! /not found|manifest unknown/i.test( result.stderr ) ) {
		if ( capture( 'docker', [ 'image', 'inspect', site.image ] ).code === 0 ) {
			log( '  could not pull; using the image already here.' );
			return;
		}

		throw new Error( `Could not pull ${ site.image }. Nothing changed.\n${ result.stderr }` );
	}

	if ( site.wordpress === TRUNK ) {
		throw new Error( `There is no ${ site.image } image for trunk to run on. Nothing changed.` );
	}

	const version = site.wordpress;

	if ( ( await exitCode( 'docker', [ 'manifest', 'inspect', `wordpress:${ version }` ] ) ) !== 0 ) {
		throw new Error(
			`There is no WordPress "${ version }" image. Nothing changed.\n` +
				'Use a released version (7.2, 7.1.3), beta, or trunk.'
		);
	}

	const codes = await Promise.all(
		PHP_VERSIONS.map( ( php ) =>
			exitCode( 'docker', [ 'manifest', 'inspect', `wordpress:${ version }-php${ php }-apache` ] )
		)
	);
	const published = PHP_VERSIONS.filter( ( php, index ) => codes[ index ] === 0 );

	throw new Error(
		`WordPress ${ version } has no image for PHP ${ site.php }, so this site can't run it. Nothing changed.\n` +
			( published.length
				? `It is published for PHP ${ published.join( ', ' ) }.`
				: 'No PHP version of it is published as an Apache image.' )
	);
}

/**
 * Lists the plugins and themes a core volume holds.
 *
 * @param {string} volume Volume name.
 * @param {string} image  Image with a shell.
 * @return {string[]} Paths relative to wp-content.
 */
function contentEntries( volume, image ) {
	const { stdout } = capture( 'docker', [
		'run',
		'--rm',
		'--pull',
		'never',
		'-v',
		`${ volume }:/v:ro`,
		'--entrypoint',
		'sh',
		image,
		'-c',
		'cd /v/wp-content && find plugins themes -mindepth 1 -maxdepth 1 ! -name index.php',
	] );

	return stdout.split( '\n' ).filter( Boolean );
}

/**
 * Picks the line worth showing from a failed command's output.
 *
 * Compose's progress lines and PHP's stack trace bury the cause.
 *
 * @param {Object} result Captured result.
 * @return {string} One line.
 */
function cause( result ) {
	const lines = `${ result.stderr }\n${ result.stdout }`
		.split( '\n' )
		.map( ( line ) => line.trim() )
		.filter( ( line ) => line && ! /^(Container |#\d|Stack trace:|thrown)/.test( line ) );

	return lines.find( ( line ) => /error/i.test( line ) ) ?? lines.pop() ?? `exit ${ result.code }`;
}

/**
 * Runs wp-cli against a site through its compose file.
 *
 * @param {Object}   site Resolved site.
 * @param {string[]} args wp-cli arguments.
 * @return {Object} { code, stdout, stderr }
 */
function wp( site, args ) {
	return capture( 'docker', [
		'compose',
		'-f',
		path.join( siteDir( site.slug ), 'docker-compose.yml' ),
		'run',
		'--rm',
		'-T',
		'--entrypoint',
		'wp',
		'cli',
		...args,
	] );
}

/**
 * Writes a site's compose file, starts it, and waits for core to be in place.
 *
 * @param {Object} site Resolved site.
 * @return {Promise<void>}
 */
async function bringUp( site ) {
	writeCompose( site );

	const up = capture( 'docker', [
		'compose',
		'-f',
		path.join( siteDir( site.slug ), 'docker-compose.yml' ),
		'up',
		'-d',
	] );

	if ( up.code !== 0 ) {
		throw new Error( `Could not start ${ site.slug }: ${ cause( up ) }` );
	}

	const container = `hp-site-${ site.slug }`;
	const ready = await waitFor(
		() =>
			capture( 'docker', [ 'exec', container, 'test', '-f', '/var/www/html/wp-load.php' ] ).code === 0,
		{ timeout: 120000 }
	);

	if ( ! ready ) {
		throw new Error( `${ site.slug }: WordPress files never appeared.` );
	}
}

/**
 * Runs WordPress's database upgrade for a site.
 *
 * @param {Object} site Resolved site.
 * @return {string} wp-cli's report.
 */
function upgradeDatabase( site ) {
	const args = [ 'core', 'update-db', '--skip-plugins', '--skip-themes' ];

	// These sites run the image's wp-config.php, so only `config` can make one a
	// network.
	if ( site.config.MULTISITE ) {
		args.push( '--network' );
	}

	const result = wp( site, args );

	if ( result.code !== 0 ) {
		throw new Error( `wp core update-db failed: ${ cause( result ) }` );
	}

	return result.stdout.split( '\n' ).pop();
}

/**
 * Describes how long ago a time was.
 *
 * @param {string} iso ISO 8601 time.
 * @return {string} E.g. "3 days".
 */
function age( iso ) {
	const minutes = Math.max( 0, Math.round( ( Date.now() - Date.parse( iso ) ) / 60000 ) );

	if ( ! minutes ) {
		return 'under a minute';
	}

	const [ amount, unit ] =
		minutes < 60
			? [ minutes, 'minute' ]
			: minutes < 48 * 60
			? [ Math.round( minutes / 60 ), 'hour' ]
			: [ Math.round( minutes / ( 24 * 60 ) ), 'day' ];

	return `${ amount } ${ unit }${ amount === 1 ? '' : 's' }`;
}

/**
 * Refuses a site whose core this module can't manage.
 *
 * @param {Object} site Site as configured.
 */
function refuseCheckout( site ) {
	if ( site.core ) {
		throw new Error(
			`${ site.slug } runs the WordPress checkout at ${ site.core }. Change its version there; ` +
				'nothing was touched.'
		);
	}
}

/**
 * Requires that a site has a core volume to work from.
 *
 * @param {Object} site Site as it runs.
 */
function requireStarted( site ) {
	if ( ! volumeExists( volumeName( site ) ) ) {
		throw new Error( `${ site.slug } has no core yet. Run \`happyprime-env start ${ site.slug }\` first.` );
	}
}

/**
 * Prints the configured, overriding, and running WordPress version of each site.
 *
 * @param {Object[]} sites Sites as configured.
 * @param {Function} log   Logger.
 */
export function coreStatus( sites, log ) {
	for ( const site of sites ) {
		log( site.slug );

		if ( site.core ) {
			log( `  core        checkout at ${ site.core }` );
			continue;
		}

		const state = readState( site.slug );

		const active = effective( site );
		const running = siteVersion( active );

		log( `  configured  ${ site.wordpress }` );
		log(
			`  override    ${
				active.override
					? `${ active.override }, against database ${ active.database }`
					: 'none'
			}`
		);
		log( `  running     ${ running ? running.version : 'not started' }` );

		const copies = Object.entries( state.copies ?? {} );
		if ( copies.length ) {
			log(
				`  copies      ${ copies
					.map( ( [ version, copy ] ) => `${ version } (${ age( copy.created ) } old)` )
					.join( ', ' ) }`
			);
		}

		if ( active.override ) {
			log( `  go back     happyprime-env core switch --reset ${ site.slug }` );
		}
	}
}

/**
 * Normalizes a requested version.
 *
 * @param {string} version Version as typed.
 * @return {string} Version.
 */
function normalizeVersion( version ) {
	if ( ! /^[a-z0-9][a-z0-9._-]*$/i.test( version ) ) {
		throw new Error( `"${ version }" is not a WordPress version.` );
	}

	return version === 'nightly' ? TRUNK : version;
}

/**
 * Switches a site to another WordPress version.
 *
 * Every step that can fail runs before the site is touched: the image is
 * pulled, the target volume prepared, and the database copied while the
 * current version keeps serving. Only then is the site recreated on the
 * target. If that fails, the site is recreated as it was.
 *
 * @param {Object}   site              Site as configured.
 * @param {string}   request           A version, or `--previous` or `--reset`.
 * @param {Object}   options           Options.
 * @param {boolean}  options.fresh     Recreate the target's database copy and volume.
 * @param {Function} options.log       Logger.
 * @return {Promise<void>}
 */
export async function switchCore( site, request, { fresh = false, log = console.log } = {} ) {
	refuseCheckout( site );

	const state = readState( site.slug );
	const current = effective( site );

	let target;
	if ( request === '--reset' ) {
		target = site.wordpress;
	} else if ( request === '--previous' ) {
		target = ( state.previous ?? [] ).find( ( version ) => version !== current.wordpress );
		if ( ! target ) {
			throw new Error( `${ site.slug } has no previous version to go back to.` );
		}
	} else {
		target = normalizeVersion( request );
	}

	if ( target === current.wordpress ) {
		if ( fresh ) {
			throw new Error(
				`${ site.slug } is running ${ target }, so there is nothing to copy a fresh one from.\n` +
					'Switch to another version first.'
			);
		}
		log( `${ site.slug } is already on ${ target }.` );
		return;
	}

	if ( fresh && target === site.wordpress ) {
		throw new Error(
			`${ target } is ${ site.slug }'s configured version. It always runs against its own database ` +
				'and volume, so there is no copy to make fresh.'
		);
	}

	const next = atVersion( site, target );
	const toConfigured = ! next.override;

	// Going back to the configured version needs nothing from the version
	// being left, which may have lost its volume.
	const hasSource = volumeExists( volumeName( current ) );
	if ( ! toConfigured ) {
		requireStarted( current );
	}

	const before = siteVersion( current );
	log( `${ site.slug }: WordPress ${ before?.version ?? current.wordpress } → ${ target }` );

	await pullImage( next, log );

	const fromVolume = volumeName( current );
	const toVolume = volumeName( next );
	const currentImage = current.image ?? defaultImage( current );

	// Removed again if the switch fails, so a retry starts clean.
	const made = { volume: false, database: false };

	// A database copy is only ever replaced on request: it may hold work. A
	// volume without its copy is left from an old configuration, and one whose
	// copy is being replaced must go with it.
	const reuseDatabase = ! toConfigured && ! fresh && databaseExists( next.database );
	const reuseVolume = volumeExists( toVolume ) && ( toConfigured || reuseDatabase );

	let leftBehind = [];
	if ( reuseVolume && hasSource ) {
		const there = contentEntries( toVolume, currentImage );
		leftBehind = contentEntries( fromVolume, currentImage ).filter( ( entry ) => ! there.includes( entry ) );
	}

	try {
		if ( toConfigured && ! reuseVolume ) {
			log(
				`  The ${ target } core volume is gone, so it starts fresh from the image, without ` +
					'plugins wp-cli installed there.'
			);
		}

		if ( reuseDatabase ) {
			const created = state.copies?.[ target ]?.created;
			log(
				`  reusing ${ target }'s database copy ${ next.database }${
					created ? `, made ${ age( created ) } ago` : ''
				}. --fresh replaces it with a new copy of this site.`
			);
		}

		if ( ! toConfigured && ! reuseVolume ) {
			if ( volumeExists( toVolume ) ) {
				removeVolume( toVolume );
			}

			log(
				target === TRUNK
					? '  downloading the nightly into a new core volume…'
					: `  copying ${ target } core into a new volume…`
			);
			createVolume( next );
			made.volume = true;

			const prepared = inContainer(
				target === TRUNK ? `wordpress:cli-php${ site.php }` : next.image,
				[ `${ fromVolume }:/from:ro`, `${ toVolume }:/to` ],
				PREPARE_VOLUME,
				[ target === TRUNK ? TRUNK : 'release' ]
			);

			if ( prepared.code !== 0 ) {
				throw new Error( `Could not prepare the ${ target } core volume: ${ cause( prepared ) }` );
			}
		}

		if ( ! toConfigured && ! reuseDatabase ) {
			log( `  copying database ${ current.database } to ${ next.database }…` );
			made.database = true;
			cloneDatabase( current.database, next.database );
		}
	} catch ( error ) {
		cleanUp( made, next );
		throw new Error( `${ error.message }\n${ site.slug } is still on ${ before?.version ?? current.wordpress }.` );
	}

	let upgraded;
	try {
		log( '  starting…' );
		await bringUp( next );
		upgraded = upgradeDatabase( next );
	} catch ( error ) {
		log( `  failed: ${ error.message }` );
		log( `  going back to ${ current.wordpress }…` );

		try {
			await bringUp( current );
		} catch ( restoreError ) {
			throw new Error( `Could not restart ${ current.wordpress } either: ${ restoreError.message }` );
		}

		cleanUp( made, next );
		throw new Error(
			`${ site.slug } did not start on ${ target }, and is back on ${ before?.version ?? current.wordpress }.`
		);
	}

	const after = siteVersion( next );

	state.configured = site.wordpress;
	state.previous = [
		current.wordpress,
		...( state.previous ?? [] ).filter( ( v ) => v !== current.wordpress && v !== target ),
	].slice( 0, HISTORY );

	if ( toConfigured ) {
		delete state.version;
	} else {
		state.version = target;
	}

	if ( made.database ) {
		state.copies = {
			...state.copies,
			[ target ]: { database: next.database, created: new Date().toISOString() },
		};
	}

	writeState( site.slug, state );

	log( `  ${ upgraded }` );
	log(
		`\n${ site.slug } now runs WordPress ${ after?.version ?? target } (was ${
			before?.version ?? current.wordpress
		}), against database ${ next.database }.`
	);

	if ( leftBehind.length ) {
		log( `Not carried over from ${ current.wordpress }: ${ leftBehind.join( ', ' ) }` );
	}

	if ( current.override ) {
		log(
			`${ current.wordpress }'s database ${ current.database }${ hasSource ? ' and core volume are' : ' is' } ` +
				`kept; \`core switch ${ current.wordpress }\` resumes ${ hasSource ? 'them' : 'it' }.`
		);
	}

	log( 'Uploads and the repo\'s code are shared by every version, so changes to them carry over.' );

	if ( ! toConfigured ) {
		log( `To go back to ${ site.wordpress }: happyprime-env core switch --reset ${ site.slug }` );
	}
}

/**
 * Removes what a failed switch made.
 *
 * A copy made with --fresh replaced the old one, so that is gone too, and the
 * state stops listing it.
 *
 * @param {Object} made { volume, database } flags.
 * @param {Object} site Site at the version switched to.
 */
function cleanUp( made, site ) {
	if ( made.volume ) {
		removeVolume( volumeName( site ) );
	}

	if ( made.database ) {
		dropDatabase( site.database );

		const state = readState( site.slug );
		if ( state.copies?.[ site.wordpress ] ) {
			delete state.copies[ site.wordpress ];
			writeState( site.slug, state );
		}
	}
}

/**
 * Checks whether a version names one exact release rather than a moving tag.
 *
 * @param {string} version WordPress version.
 * @return {boolean} True for an exact pin.
 */
export function isExactPin( version ) {
	return /^\d+\.\d+\.\d+/.test( version ) || /^(beta|rc)-/i.test( version );
}

/**
 * Removes all but the newest few refresh snapshots.
 *
 * @param {string} dir Snapshot directory.
 */
function pruneSnapshots( dir ) {
	const files = fs.readdirSync( dir );
	const stamps = [ ...new Set( files.map( ( file ) => file.split( '-' )[ 0 ] ) ) ].sort().reverse();

	for ( const stamp of stamps.slice( KEEP_SNAPSHOTS ) ) {
		for ( const file of files.filter( ( name ) => name.startsWith( `${ stamp }-` ) ) ) {
			fs.rmSync( path.join( dir, file ), { force: true } );
		}
	}
}

/**
 * Moves a site to the newest release under its moving tag, in place.
 *
 * The site is stopped, its database dumped and its core backed up, then core
 * is replaced in its volume. On failure both are restored and the site
 * restarted.
 *
 * @param {Object}   site        Site as configured.
 * @param {Object}   options     Options.
 * @param {Function} options.log Logger.
 * @return {Promise<void>}
 */
export async function refreshCore( site, { log = console.log } = {} ) {
	refuseCheckout( site );

	const active = effective( site );
	const version = active.wordpress;
	const image = active.image ?? defaultImage( active );

	if ( isExactPin( version ) ) {
		throw new Error(
			`${ site.slug } runs ${ version }, an exact version, and refresh only moves a tag like 7.1.\n` +
				`To run another version: happyprime-env core switch <version> ${ site.slug }`
		);
	}

	requireStarted( active );

	const volume = volumeName( active );
	const before = volumeVersion( volume, image ) ?? siteVersion( active );

	log( `${ site.slug }: WordPress ${ before?.version }, looking for a newer ${ version }…` );

	// The daily pull may be hours old, and a refresh is a request for now.
	await pullImage( { ...active, image }, log );

	if ( version !== TRUNK ) {
		const latest = imageVersion( image );
		if ( latest && before && latest.version === before.version ) {
			log( `  already on ${ before.version }, the latest ${ version }.` );
			return;
		}
	}

	const dir = path.join( siteDir( site.slug ), 'snapshots' );
	fs.mkdirSync( dir, { recursive: true } );

	const stamp = new Date().toISOString().replace( /[-:]/g, '' ).replace( /\.\d+Z$/, 'Z' );
	const prefix = path.join( dir, `${ stamp }-${ before?.version ?? version }` );
	const dump = `${ prefix }.sql`;
	const backup = `${ prefix }-core.tar.gz`;

	const compose = [ 'compose', '-f', path.join( siteDir( site.slug ), 'docker-compose.yml' ) ];

	// Stopped, so nothing writes to the database after the dump that a restore
	// would then discard.
	log( '  stopping to take a snapshot…' );
	capture( 'docker', [ ...compose, 'stop', 'wordpress' ] );

	// Set once core starts changing. Before that, a failure leaves core as it was
	// and a half-written backup must not be restored over it.
	let replacing = false;

	try {
		dumpDatabase( active.database, dump );

		const fd = fs.openSync( backup, 'w' );
		let tarred;
		try {
			tarred = capture(
				'docker',
				[
					'run',
					'--rm',
					'--pull',
					'never',
					'-v',
					`${ volume }:/v:ro`,
					'--entrypoint',
					'tar',
					image,
					'-C',
					'/v',
					'--exclude=./wp-content',
					'--exclude=./wp-config.php',
					'-czf',
					'-',
					'.',
				],
				{ stdio: [ 'ignore', fd, 'pipe' ] }
			);
		} finally {
			fs.closeSync( fd );
		}

		if ( tarred.code !== 0 ) {
			throw new Error( `Could not back up core: ${ tarred.stderr }` );
		}

		log( `  snapshot  ${ dump }` );
		log( `            ${ backup }` );

		log( version === TRUNK ? '  downloading the nightly…' : '  replacing core…' );
		replacing = true;
		const replaced = inContainer(
			version === TRUNK ? `wordpress:cli-php${ site.php }` : image,
			[ `${ volume }:/var/www/html` ],
			REPLACE_CORE,
			[ version === TRUNK ? TRUNK : 'release' ]
		);

		if ( replaced.code === 3 ) {
			fs.rmSync( dump, { force: true } );
			fs.rmSync( backup, { force: true } );
			await bringUp( active );
			log( `  already on ${ before?.version }, the latest ${ version }.` );
			return;
		}

		if ( replaced.code !== 0 ) {
			throw new Error( `Could not replace core: ${ replaced.stderr }` );
		}
	} catch ( error ) {
		if ( replacing ) {
			restoreCore( volume, image, backup );
		}
		await bringUp( active );
		throw new Error( `${ error.message }\n${ site.slug } was restarted as it was.` );
	}

	let upgraded;
	try {
		await bringUp( active );
		upgraded = upgradeDatabase( active );
	} catch ( error ) {
		log( `  failed: ${ error.message }` );
		log( '  restoring the snapshot…' );

		capture( 'docker', [ ...compose, 'stop', 'wordpress' ] );
		restoreCore( volume, image, backup );
		restoreDatabase( active.database, dump );
		await bringUp( active );

		throw new Error( `${ site.slug } did not start on the new core, and is back on ${ before?.version }.` );
	}

	pruneSnapshots( dir );

	const after = siteVersion( active );
	log( `  ${ upgraded }` );
	log( `\n${ site.slug } now runs WordPress ${ after?.version } (was ${ before?.version }).` );
}

/**
 * Puts a core backup back in a volume.
 *
 * @param {string} volume Volume name.
 * @param {string} image  Image with sh and tar.
 * @param {string} file   Backup made by refreshCore().
 */
function restoreCore( volume, image, file ) {
	const fd = fs.openSync( file, 'r' );

	try {
		const result = inContainer( image, [ `${ volume }:/var/www/html` ], RESTORE_CORE, [], {
			stdio: [ fd, 'pipe', 'pipe' ],
		} );

		if ( result.code !== 0 ) {
			throw new Error( `Could not restore core from ${ file }: ${ result.stderr }` );
		}
	} finally {
		fs.closeSync( fd );
	}
}

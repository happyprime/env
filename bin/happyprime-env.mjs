#!/usr/bin/env node
/**
 * happyprime-env — run a WordPress project locally.
 *
 *   happyprime-env start [site…]    Start this repo's sites (and shared services)
 *   happyprime-env stop [site…]     Stop this repo's sites
 *   happyprime-env reset [site…]    Drop the database and reinstall WordPress fresh
 *                                   ( asks first; --yes / -y skips the prompt;
 *                                   --force includes sites that set `core` )
 *   happyprime-env destroy [site…]  Stop and delete containers, volumes, database
 *   happyprime-env prune [--yes]    Remove site containers stopped 30+ days, and core
 *                                   volumes and images nothing uses ( asks first )
 *   happyprime-env status           What's running in this repo
 *   happyprime-env list [--json]    Every site on this machine, stopped or running,
 *                                   and the checkout that owns it
 *   happyprime-env doctor [site]    Check the machine, shared services, and this
 *                                   repo's sites, read-only ( --json; exits 1 on
 *                                   a failed check )
 *   happyprime-env cli <site> …     Run wp-cli against a site
 *   happyprime-env cert [--only]    Reissue the certificate ( `start` does this for
 *                                   you; --only drops names other projects added )
 *   happyprime-env services stop    Stop the shared proxy, mysql, and mail
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { altisRunning, startAltis, stopAltis } from '../lib/altis.mjs';
import { regenerateCert } from '../lib/cert.mjs';
import { loadConfig } from '../lib/config.mjs';
import { siteDir, writeCompose, MYSQL_PASSWORD, MYSQL_USER } from '../lib/compose.mjs';
import { capture, dockerAvailable, isRunning, pullDaily, run, waitFor } from '../lib/docker.mjs';
import { formatDoctor, runDoctor } from '../lib/doctor.mjs';
import { machineConfig } from '../lib/machine.mjs';
import { applyPrune, prunePlan, STALE_DAYS } from '../lib/prune.mjs';
import { knownSites, recordOwner } from '../lib/registry.mjs';
import {
	ensureDatabase,
	ensureServices,
	mailHostFor,
	MAILPIT_CONTAINER,
	MYSQL_CONTAINER,
	PROXY_CONTAINER,
	runningMailHost,
	stopServices,
} from '../lib/services.mjs';

const log = ( ...args ) => console.log( ...args );
const fail = ( message ) => {
	console.error( `\nError: ${ message }\n` );
	process.exit( 1 );
};

/**
 * Ask a yes/no question and resolve to the answer.
 *
 * Only "y"/"yes" counts as consent; anything else, including a bare Enter, is a
 * no — the safe default for a destructive prompt. With no terminal to ask (a
 * script, a CI job) there's no one to answer, so it declines rather than block
 * forever waiting on a stdin that will never arrive; `--yes` is how those cases
 * say they meant it.
 *
 * @param {string} question Text to show, without the trailing prompt.
 * @return {Promise<boolean>} Whether the user said yes.
 */
function confirm( question ) {
	if ( ! process.stdin.isTTY ) {
		return Promise.resolve( false );
	}

	const rl = readline.createInterface( { input: process.stdin, output: process.stdout } );

	return new Promise( ( resolve ) => {
		rl.question( `${ question } [y/N] `, ( answer ) => {
			rl.close();
			resolve( /^y(es)?$/i.test( answer.trim() ) );
		} );
	} );
}

/**
 * This project's hosts, if you're standing in a project.
 *
 * For the commands that are about the machine rather than a site: they work
 * either way, and a project just tells them what it needs covering.
 *
 * @return {string[]} Hosts, or nothing.
 */
function projectHosts() {
	try {
		const config = loadConfig();
		return config.altis?.hosts ?? config.sites.flatMap( ( site ) => site.hosts );
	} catch {
		return [];
	}
}

/**
 * Refuses a command that Local Server owns in an Altis project.
 *
 * @param {Object} config  Loaded config.
 * @param {string} command Command name.
 */
function refuseAltis( config, command ) {
	if ( config.altis ) {
		throw new Error(
			`\`happyprime-env ${ command }\` doesn't apply to an Altis project. Local Server owns its\n` +
				'containers and database: see `composer server --help`.'
		);
	}
}

/**
 * Compose args targeting one site's generated file.
 *
 * @param {Object} site Resolved site.
 * @return {string[]} Arguments for docker.
 */
function composeArgs( site ) {
	return [ 'compose', '-f', path.join( siteDir( site.slug ), 'docker-compose.yml' ) ];
}

/**
 * Run wp-cli against a site.
 *
 * @param {Object}   site    Resolved site.
 * @param {string[]} args    wp-cli arguments.
 * @param {boolean}  quiet   Capture output instead of streaming it.
 * @return {Object|Promise<number>} Captured result, or an exit code.
 */
function wp( site, args, quiet = false ) {
	// Straight to wp, past the image's entrypoint. That script asks `wp help`
	// whether its first argument is a wp-cli command, and answering loads
	// WordPress and every active plugin before the real command starts.
	const full = [ ...composeArgs( site ), 'run', '--rm', '-T', '--entrypoint', 'wp', 'cli', ...args ];
	return quiet ? capture( 'docker', full ) : run( 'docker', full );
}

/**
 * Select the sites named on the command line, or all of them.
 *
 * @param {Object[]} sites Resolved sites.
 * @param {string[]} names Requested slugs.
 * @return {Object[]} Selected sites.
 */
function select( sites, names ) {
	if ( ! names.length ) {
		return sites;
	}

	return names.map( ( name ) => {
		const site = sites.find( ( s ) => s.slug === name );
		if ( ! site ) {
			fail( `No site "${ name }" in this project. Available: ${ sites.map( ( s ) => s.slug ).join( ', ' ) }` );
		}
		return site;
	} );
}

/**
 * Print where the sites that just started can be reached.
 *
 * @param {Object[]} sites Resolved sites.
 */
function announce( sites ) {
	log( '\nReady:' );

	for ( const site of sites ) {
		// A checked-in core comes with its own database and users.
		log( `  https://${ site.host }${ site.core ? '' : '  (admin / password)' }` );

		for ( const alias of site.hosts.slice( 1 ) ) {
			log( `  https://${ alias }  (also routed here)` );
		}
	}

	log( `  https://${ mailHostFor( sites.map( ( site ) => site.host ) ) }  (mail catcher)` );
	log( '' );
}

/**
 * Print where an Altis project can be reached, and what a browser can't resolve yet.
 *
 * @param {Object}   altis   Resolved Altis project.
 * @param {string[]} missing Hosts that don't resolve to the proxy.
 */
function announceAltis( altis, missing ) {
	log( `\nReady:\n  https://${ altis.host }\n` );

	if ( missing.length ) {
		const { bindAddress } = machineConfig();

		log(
			`${ missing.join( ', ' ) } must resolve to the proxy at ${ bindAddress } for a browser\n` +
				'to reach it. Add this line to /etc/hosts:\n' +
				`  ${ bindAddress } ${ missing.join( ' ' ) }\n`
		);
	}
}

/**
 * Bring up one site.
 *
 * @param {Object} site    Resolved site.
 * @param {Object} config  Loaded config, for the ownership record.
 * @return {Promise<void>}
 */
async function startSite( site, config ) {
	log( `\n${ site.slug } → https://${ site.host }` );

	ensureDatabase( site.slug );

	// Bind-mounted, and every client repo gitignores it. A checked-in core
	// brings its own.
	if ( ! site.core ) {
		fs.mkdirSync( path.join( site.root, 'uploads' ), { recursive: true } );
	}

	// Not refused: a repo being moved looks just like this until its old copy
	// is gone. But the two checkouts now share a container, a database, and
	// this compose file, and nothing else would say so.
	for ( const rival of recordOwner( site, config ) ) {
		log(
			`\n  Warning: ${ rival } also declares "${ site.slug }".\n` +
				`  Both share container hp-site-${ site.slug } and database ${ site.slug }; this start takes them over.\n` +
				'  Rename the site in one of them to keep them apart.\n'
		);
	}

	writeCompose( site );

	// The cli service sits behind a profile, which `pull` skips unless named.
	const pulled = await pullDaily( path.join( siteDir( site.slug ), 'pulled' ), [
		...composeArgs( site ),
		'--profile',
		'cli',
	] );

	if ( pulled === 'failed' ) {
		log( '  Starting with the images already here.' );
	}

	const code = await run( 'docker', [ ...composeArgs( site ), 'up', '-d' ] );
	if ( code !== 0 ) {
		throw new Error( `Could not start ${ site.slug }.` );
	}

	// The image copies core into the volume on first boot; wp-cli can't run
	// until that lands.
	const container = `hp-site-${ site.slug }`;
	const ready = await waitFor(
		() =>
			capture( 'docker', [ 'exec', container, 'test', '-f', '/var/www/html/wp-load.php' ] )
				.code === 0,
		{ timeout: 120000 }
	);

	if ( ! ready ) {
		throw new Error( `${ site.slug }: WordPress files never appeared.` );
	}

	// Check before installing. wp-env's setup runs `wp core install`
	// unconditionally inside a pipefail chain, so against a database that
	// already has WordPress it aborts and silently skips the rest of its setup.
	//
	// Every wp-cli call spawns a container and loads WordPress, which on a big
	// site is seconds — so an already-installed site does exactly one of them
	// and stops. Its database already knows what's active.
	const installed = wp( site, [ 'core', 'is-installed' ], true ).code === 0;

	if ( ! installed ) {
		log( '  installing WordPress…' );
		const result = wp(
			site,
			[
				'core',
				'install',
				`--url=https://${ site.host }`,
				`--title=${ site.slug }`,
				'--admin_user=admin',
				'--admin_password=password',
				`--admin_email=admin@${ site.host }`,
				'--skip-email',
			],
			true
		);

		if ( result.code !== 0 ) {
			throw new Error(
				`${ site.slug }: install failed: ${ result.stderr || result.stdout }`
			);
		}

		// Only on a fresh install. On an existing database the active theme is
		// already decided, and overriding it would be wrong.
		if ( site.themes.length ) {
			log( `  activating theme ${ site.themes[ 0 ].name }…` );
			wp( site, [ 'theme', 'activate', site.themes[ 0 ].name ], true );
		}
	}

	const declared = site.plugins.filter( ( plugin ) => plugin.declared );
	if ( ! declared.length ) {
		return;
	}

	// --skip-plugins and --skip-themes keep the site's own code out of the
	// listing and the install: one reads status from the database, the other
	// only unpacks files. Loading that code would run every active plugin on
	// every start, which is slow on a big site and, on a copy of production,
	// runs code nobody asked to run.
	const skip = [ '--skip-plugins', '--skip-themes' ];

	// One listing, then at most one install and one activate — rather than two
	// calls per plugin.
	const listed = wp( site, [ 'plugin', 'list', '--format=json', ...skip ], true );
	let present = new Map();
	try {
		present = new Map(
			JSON.parse( listed.stdout || '[]' ).map( ( plugin ) => [ plugin.name, plugin.status ] )
		);
	} catch {
		// An unreadable listing just means everything looks missing; install is
		// idempotent enough to survive that.
	}

	const missing = declared.filter(
		( plugin ) => plugin.type === 'install' && ! present.has( plugin.name )
	);
	if ( missing.length ) {
		log( `  installing ${ missing.length } plugin(s)…` );

		// `--version` is a flag on the command rather than on a plugin, so a
		// pinned plugin can't share a call with anything: every plugin named
		// alongside it would be held to that same version. Unpinned ones still
		// batch, which is the common case.
		const unpinned = missing.filter( ( plugin ) => ! plugin.version );

		if ( unpinned.length ) {
			wp( site, [ 'plugin', 'install', ...unpinned.map( ( p ) => p.source ), ...skip ], true );
		}

		for ( const plugin of missing.filter( ( p ) => p.version ) ) {
			wp(
				site,
				[ 'plugin', 'install', plugin.source, `--version=${ plugin.version }`, ...skip ],
				true
			);
		}
	}

	// `active-network` counts: a network-activated plugin is on for every site.
	const inactive = declared.filter(
		( plugin ) => ! present.get( plugin.name )?.startsWith( 'active' )
	);
	if ( ! inactive.length ) {
		return;
	}

	const names = inactive.map( ( plugin ) => plugin.name );

	// Only on a fresh install, as with the theme. An installed site's database
	// already says what's active, and a copy of production often has a plugin
	// switched off on purpose, such as one that sends mail or takes payments.
	// Switching it back on every start would undo that without a word, so this
	// names what's off instead. A listing that failed names nothing, since
	// everything would look off.
	if ( installed ) {
		if ( listed.code === 0 ) {
			log( `  declared but inactive: ${ names.join( ', ' ) }. To activate:` );
			log( `    happyprime-env cli ${ site.slug } plugin activate ${ names.join( ' ' ) }` );
		}
		return;
	}

	log( `  activating ${ inactive.length } plugin(s)…` );

	// --skip-themes because a theme is allowed to depend on a plugin in this
	// very list, and loading it here is what makes that dependency circular:
	// the theme fatals for want of the plugin, wp-cli aborts, and the plugin
	// it was missing never activates. The theme loads normally on a real
	// request, by which time the plugin is active.
	const result = wp( site, [ 'plugin', 'activate', ...names, '--skip-themes' ], true );

	// Worth stopping for. Silently carrying on prints a ready site that is
	// missing half its code, and the failure only resurfaces as whatever
	// breaks first in the browser.
	if ( result.code !== 0 ) {
		throw new Error(
			`${ site.slug }: could not activate ${ names.join( ', ' ) }: ` +
				( result.stderr || result.stdout )
		);
	}
}

/**
 * happyprime-env start
 *
 * @param {string[]} names Site slugs.
 */
async function start( names ) {
	const config = loadConfig();

	if ( config.altis ) {
		announceAltis( config.altis, await startAltis( config.altis, log ) );
		return;
	}

	const selected = select( config.sites, names );

	await ensureServices( { hosts: selected.flatMap( ( site ) => site.hosts ), log } );

	for ( const site of selected ) {
		await startSite( site, config );
	}

	announce( selected );
}

/**
 * happyprime-env stop
 *
 * @param {string[]} names Site slugs.
 */
async function stop( names ) {
	const config = loadConfig();

	if ( config.altis ) {
		log( `Stopping ${ config.altis.name }…` );
		await stopAltis( config.altis );
		return;
	}

	for ( const site of select( config.sites, names ) ) {
		const file = path.join( siteDir( site.slug ), 'docker-compose.yml' );
		if ( ! fs.existsSync( file ) ) {
			continue;
		}
		log( `Stopping ${ site.slug }…` );
		// `stop`, not `down`: keeping the containers means starting again is
		// seconds rather than a full recreate. `destroy` is the one that removes
		// things.
		await run( 'docker', [ ...composeArgs( site ), 'stop' ] );
	}
}

/**
 * happyprime-env destroy
 *
 * @param {string[]} names Site slugs.
 */
async function destroy( names ) {
	const config = loadConfig();
	refuseAltis( config, 'destroy' );

	for ( const site of select( config.sites, names ) ) {
		const file = path.join( siteDir( site.slug ), 'docker-compose.yml' );

		if ( fs.existsSync( file ) ) {
			log( `Destroying ${ site.slug }…` );
			await run( 'docker', [ ...composeArgs( site ), 'down', '-v' ] );
		}

		// `down -v` only knows about the volume the current config names, but core
		// volumes are keyed by WordPress version, so any other version this site
		// has ever run is still sitting there.
		const stale = capture( 'docker', [
			'volume',
			'ls',
			'-q',
			'--filter',
			`name=hp-site-${ site.slug }_hp-core-`,
		] ).stdout
			.split( '\n' )
			.filter( Boolean );

		if ( stale.length ) {
			capture( 'docker', [ 'volume', 'rm', '-f', ...stale ] );
		}

		if ( isRunning( MYSQL_CONTAINER ) ) {
			capture( 'docker', [
				'exec',
				MYSQL_CONTAINER,
				'mariadb',
				`-u${ MYSQL_USER }`,
				`-p${ MYSQL_PASSWORD }`,
				'-e',
				`DROP DATABASE IF EXISTS \`${ site.slug }\``,
			] );
		}

		fs.rmSync( siteDir( site.slug ), { recursive: true, force: true } );
	}
}

/**
 * happyprime-env reset
 *
 * Clear a site's data and reinstall WordPress from scratch, keeping the
 * containers, core volume, and certificate. Faster than `destroy` followed by
 * `start`, and it never touches the shared services or other projects.
 *
 * @param {string[]} args Site slugs, optionally with `--yes`/`-y` and `--force`.
 */
async function reset( args ) {
	const assumeYes = args.some( ( arg ) => arg === '--yes' || arg === '-y' );
	const force = args.includes( '--force' );
	const names = args.filter( ( arg ) => ! [ '--yes', '-y', '--force' ].includes( arg ) );

	const config = loadConfig();
	refuseAltis( config, 'reset' );

	const selected = select( config.sites, names );

	// A checked-in core's database is usually an import that took real effort
	// to get, and a multisite one can't be reinstalled at all.
	const core = selected.filter( ( site ) => site.core );
	if ( core.length && ! force ) {
		throw new Error(
			`Not resetting ${ core.map( ( site ) => site.slug ).join( ', ' ) }: a site that sets "core" ` +
				'usually runs on an imported database, and reset would drop it for a fresh install.\n' +
				'Re-import the dump instead, or pass --force to reset anyway.'
		);
	}

	// Dropping databases is the one thing here that loses work and can't be
	// undone, so confirm it — unless `--yes` already stood in for the answer.
	if ( ! assumeYes ) {
		const which = selected.map( ( site ) => site.slug ).join( ', ' );
		const ok = await confirm(
			`Drop the database and reinstall WordPress for ${ which }? This deletes all data.`
		);
		if ( ! ok ) {
			log( 'Nothing changed.' );
			return;
		}
	}

	// mysql has to be up to drop anything, and a stopped site is a fair thing to
	// reset — so bring the shared services up first, exactly as `start` does.
	await ensureServices( { hosts: selected.flatMap( ( site ) => site.hosts ), log } );

	for ( const site of selected ) {
		log( `\nResetting ${ site.slug }…` );

		// Drop the whole schema rather than emptying tables: it clears anything a
		// plugin or a previous WordPress version left behind, and leaves
		// `startSite`'s `core is-installed` check reading false — which is what
		// makes it run a fresh install, activate the theme, and re-add the
		// declared plugins, the same path as a first boot. `startSite` recreates
		// the database (`ensureDatabase`) before it needs it.
		capture( 'docker', [
			'exec',
			MYSQL_CONTAINER,
			'mariadb',
			`-u${ MYSQL_USER }`,
			`-p${ MYSQL_PASSWORD }`,
			'-e',
			`DROP DATABASE IF EXISTS \`${ site.slug }\``,
		] );

		await startSite( site, config );
	}

	announce( selected );
}

/**
 * happyprime-env prune
 *
 * Works on the whole machine, not one repo, so it can clear sites whose repo
 * is gone.
 *
 * @param {string[]} args Optionally `--yes`/`-y`.
 */
async function prune( args ) {
	const assumeYes = args.some( ( arg ) => arg === '--yes' || arg === '-y' );
	const plan = prunePlan();

	const sections = [
		[ `Site containers stopped over ${ STALE_DAYS } days:`, plan.containers ],
		[ 'Core volumes no container uses:', plan.volumes ],
		[ 'Images no site uses:', plan.images ],
	].filter( ( [ , items ] ) => items.length );

	if ( ! sections.length ) {
		log( 'Nothing to prune.' );
		return;
	}

	for ( const [ heading, items ] of sections ) {
		log( `\n${ heading }` );
		for ( const item of items ) {
			log( `  ${ item.label }` );
		}
	}

	log( '\nDatabases and uploads are not touched. A site\'s next `start` recreates what it needs.\n' );

	if ( ! assumeYes && ! ( await confirm( 'Remove all of these?' ) ) ) {
		log( 'Nothing changed.' );
		return;
	}

	const failures = applyPrune( plan );

	for ( const failure of failures ) {
		log( `  could not remove ${ failure }` );
	}

	log( failures.length ? `\nDone, except ${ failures.length } above.` : 'Done.' );
}

/**
 * happyprime-env status
 */
function status() {
	log( `proxy  ${ isRunning( PROXY_CONTAINER ) ? 'running' : 'stopped' }` );
	log( `mysql  ${ isRunning( MYSQL_CONTAINER ) ? 'running' : 'stopped' }` );
	log( `mail   ${ isRunning( MAILPIT_CONTAINER ) ? 'running' : 'stopped' }` );

	let config;
	try {
		config = loadConfig();
	} catch {
		return;
	}

	log( '' );

	if ( config.altis ) {
		const up = altisRunning( config.altis );
		log( `${ up ? 'running' : 'stopped' }  ${ config.altis.name.padEnd( 32 ) } https://${ config.altis.host }` );
	}

	for ( const site of config.sites ) {
		const up = isRunning( `hp-site-${ site.slug }` );
		log( `${ up ? 'running' : 'stopped' }  ${ site.slug.padEnd( 32 ) } https://${ site.host }` );
	}
}

/**
 * happyprime-env list
 *
 * Reads the state directory and, when Docker answers, container state. It
 * starts nothing and writes nothing, so it answers with Docker down.
 *
 * @param {string[]} args Optionally `--json`.
 */
function list( args ) {
	const docker = dockerAvailable();
	const sites = knownSites( { docker } );

	// The running Mailpit's own route is the answer. Without one, show where
	// the next start would put it: from this project, or else the site most
	// recently started.
	let inbox = docker ? runningMailHost() : null;
	const running = Boolean( inbox );
	if ( ! inbox ) {
		const latest = sites
			.filter( ( site ) => site.updatedAt && site.hosts.length )
			.sort( ( a, b ) => b.updatedAt.localeCompare( a.updatedAt ) )[ 0 ];
		const hosts = projectHosts();
		try {
			inbox = mailHostFor( hosts.length ? hosts : latest?.hosts ?? [] );
		} catch {
			// An unreadable machine config; doctor says why.
		}
	}

	if ( args.includes( '--json' ) ) {
		log( JSON.stringify( { docker, inbox: inbox ? { url: `https://${ inbox }`, running } : null, sites }, null, 2 ) );
		return;
	}

	if ( inbox ) {
		log( `Inbox: https://${ inbox }${ running ? '' : '  (Mailpit not running)' }` );
	}
	if ( ! docker ) {
		log( 'Docker is not answering, so container state is unknown.' );
	}

	if ( ! sites.length ) {
		log( 'No sites on this machine yet.' );
		return;
	}

	const home = os.homedir();
	const rows = sites.map( ( site ) => [
		site.slug,
		site.url ?? '-',
		site.project ? site.project.replace( home, '~' ) : '-',
		site.database,
		site.state,
		site.flags.join( ', ' ),
	] );
	const header = [ 'SLUG', 'URL', 'PROJECT', 'DATABASE', 'STATE', 'FLAGS' ];
	const widths = header.map( ( title, i ) => Math.max( title.length, ...rows.map( ( row ) => row[ i ].length ) ) );

	log( '' );
	for ( const row of [ header, ...rows ] ) {
		log( row.map( ( cell, i ) => cell.padEnd( widths[ i ] ) ).join( '  ' ).trimEnd() );
	}

	const claimed = sites.filter( ( site ) => site.claims.length );
	if ( claimed.length ) {
		log( '\nClaimed by more than one config:' );
		for ( const site of claimed ) {
			log( `  ${ site.slug }: ${ site.claims.map( ( file ) => file.replace( home, '~' ) ).join( ', ' ) }` );
		}
	}

	if ( sites.some( ( site ) => site.flags.includes( 'inferred' ) ) ) {
		log( '\n"inferred": no ownership record yet, so the project is read from the compose file\'s mounts. The next `start` records it.' );
	}
}

/**
 * happyprime-env doctor [site]
 *
 * @param {string[]} args Optionally a site slug and `--json`.
 * @return {Promise<void>}
 */
async function doctor( args ) {
	const [ site = null ] = args.filter( ( arg ) => arg !== '--json' );
	const report = await runDoctor( { site } );

	log( args.includes( '--json' ) ? JSON.stringify( report, null, 2 ) : formatDoctor( report ) );
	process.exitCode = report.ok ? 0 : 1;
}

/**
 * happyprime-env cli <site> …
 *
 * @param {string[]} args Site slug followed by wp-cli arguments.
 */
async function cli( args ) {
	const config = loadConfig();
	refuseAltis( config, 'cli' );

	const { sites } = config;

	// With one site the slug is optional.
	let slug = args[ 0 ];
	let rest = args.slice( 1 );

	if ( sites.length === 1 && ! sites.some( ( s ) => s.slug === slug ) ) {
		slug = sites[ 0 ].slug;
		rest = args;
	}

	const [ site ] = select( sites, [ slug ] );
	const code = await wp( site, rest );
	process.exit( code );
}

const [ command, ...args ] = process.argv.slice( 2 );

// `cert` only shells out to mkcert, so it works with Docker stopped — which is
// worth keeping, since a broken certificate is a plausible reason to be here
// before anything is running. `list` and `doctor` are how you find out what's
// wrong, so they answer either way.
if ( ! [ 'cert', 'list', 'doctor' ].includes( command ) && ! dockerAvailable() ) {
	fail( 'Docker is not running.' );
}

try {
	switch ( command ) {
		case 'cert':
			// The names come from the project you're standing in, unioned with
			// whatever the certificate already covers — so reissuing here never
			// costs another project its coverage. `--only` is the way to say you
			// meant to drop it.
			regenerateCert( { hosts: projectHosts(), only: args.includes( '--only' ), log } );
			break;
		case 'start':
			await start( args );
			break;
		case 'stop':
			await stop( args );
			break;
		case 'reset':
			await reset( args );
			break;
		case 'destroy':
			await destroy( args );
			break;
		case 'prune':
			await prune( args );
			break;
		case 'status':
			status();
			break;
		case 'list':
			list( args );
			break;
		case 'doctor':
			await doctor( args );
			break;
		case 'cli':
			await cli( args );
			break;
		case 'services':
			if ( args[ 0 ] === 'stop' ) {
				await stopServices();
			} else {
				await ensureServices( { hosts: projectHosts(), log } );
			}
			break;
		default:
			log( fs.readFileSync( new URL( import.meta.url ), 'utf8' ).split( '*/' )[ 0 ].split( '\n' ).slice( 2, -1 ).map( ( l ) => l.replace( /^ \* ?/, '' ) ).join( '\n' ) );
			process.exit( command ? 1 : 0 );
	}
} catch ( error ) {
	fail( error.message );
}

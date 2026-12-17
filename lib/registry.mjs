/**
 * Every site this machine knows about, and which checkout owns each one.
 *
 * Sites are keyed by slug alone: two repos that both name a site `blog` share
 * one container, one database, and one state directory, and whichever started
 * last wrote the compose file. Nothing in that file names the repo, so `start`
 * records it beside the file in owner.json.
 *
 * A site started before that record existed has its owner inferred from the
 * compose file's bind mounts. That can be wrong: a site's `root` may sit below
 * its repo, and once a second repo has overwritten the file, the first leaves
 * no trace in it at all.
 *
 * Nothing here starts a container or writes anything but owner.json.
 */

import fs from 'node:fs';
import path from 'node:path';

import { STATE_DIR, siteDir } from './compose.mjs';
import { findConfig } from './config.mjs';
import { capture } from './docker.mjs';

const SITES_DIR = path.join( STATE_DIR, 'sites' );
const OWNER_FILE = 'owner.json';
const CONTAINER_PREFIX = 'hp-site-';
const DOCROOT = '/var/www/html';
const UPLOADS_TARGET = `${ DOCROOT }/wp-content/uploads`;

// A record keeps the checkouts that owned the slug before the current one, so a
// collision is still visible after the next `start` overwrites the record. A
// handful is plenty; the list only ever grows by one checkout at a time.
const PREVIOUS_OWNERS_KEPT = 5;

// What the package and the state directory mount into every site. None of it
// says anything about which repo the site came from.
const PACKAGE_TARGET =
	/^\/usr\/local\/etc\/php\/(hp-env-|conf\.d\/hp-env\.ini$)|\/mu-plugins\/hp-(mailpit|local)\.php$|\/uploads-fallback\.conf$/;

/**
 * Reads a JSON file, or returns null when it's missing or unreadable.
 *
 * @param {string} file Path.
 * @return {Object|null} Parsed contents.
 */
function readJson( file ) {
	try {
		return JSON.parse( fs.readFileSync( file, 'utf8' ) );
	} catch {
		return null;
	}
}

/**
 * Returns whether a project config still declares a site slug.
 *
 * Reads the raw JSON rather than resolving it, so a config that would fail to
 * load for some other reason still answers.
 *
 * @param {string} configPath Path to a .happy-env.json.
 * @param {string} slug       Site slug.
 * @return {boolean} True when the config names this slug.
 */
export function configClaims( configPath, slug ) {
	const raw = readJson( configPath );

	if ( ! raw || raw.altis ) {
		return false;
	}

	if ( raw.sites ) {
		return Object.hasOwn( raw.sites, slug );
	}

	// `host` alone is a single site named after the repo directory.
	return Boolean( raw.host ) && path.basename( path.dirname( configPath ) ) === slug;
}

/**
 * Reads a site's ownership record.
 *
 * @param {string} slug Site slug.
 * @return {Object|null} The record, or null when the site has none.
 */
export function readOwner( slug ) {
	return readJson( path.join( siteDir( slug ), OWNER_FILE ) );
}

/**
 * Returns the configs, other than the record's own, that still declare its slug.
 *
 * @param {Object} record Ownership record.
 * @return {string[]} Config paths.
 */
function rivalsOf( record ) {
	return ( record.previousOwners ?? [] )
		.map( ( owner ) => owner.configPath )
		.filter(
			( configPath ) =>
				configPath !== record.configPath &&
				fs.existsSync( configPath ) &&
				configClaims( configPath, record.slug )
		);
}

/**
 * Splits a compose volume entry into its source and target.
 *
 * @param {string} entry `source:target` with an optional `:ro`.
 * @return {Object} { source, target }
 */
function splitVolume( entry ) {
	const parts = entry.split( ':' );
	if ( [ 'ro', 'rw' ].includes( parts.at( -1 ) ) ) {
		parts.pop();
	}
	const target = parts.pop();
	return { source: parts.join( ':' ), target };
}

/**
 * Reads the hosts out of a Traefik router rule.
 *
 * @param {string} rule e.g. Host(`a.example.org`) || Host(`b.example.org`)
 * @return {string[]} Hosts, canonical first.
 */
function hostsFromRule( rule = '' ) {
	return [ ...rule.matchAll( /Host\(`([^`]+)`\)/g ) ].map( ( match ) => match[ 1 ] );
}

/**
 * Describes a site from what Docker was told to run.
 *
 * @param {Object}   input        Raw parts.
 * @param {string}   input.image  Image reference.
 * @param {string[]} input.labels Container labels as `key=value`.
 * @param {Object}   input.env    Environment.
 * @param {Object[]} input.mounts Bind mounts as { source, target }.
 * @return {Object} { hosts, wordpress, php, database, root, core, sources }
 */
function describe( { image = '', labels = [], env = {}, mounts = [] } ) {
	const tag = image.match( /^wordpress:(.+)-php(\d+\.\d+)-apache$/ );
	const rule = labels.find( ( label ) => /^traefik\.http\.routers\.[^.]+\.rule=/.test( label ) );
	const own = mounts.filter(
		( mount ) =>
			path.isAbsolute( mount.source ) &&
			! PACKAGE_TARGET.test( mount.target ) &&
			! mount.source.startsWith( STATE_DIR )
	);

	const core = own.find( ( mount ) => mount.target === DOCROOT )?.source ?? null;
	const uploads = own.find( ( mount ) => mount.target === UPLOADS_TARGET )?.source;

	return {
		hosts: hostsFromRule( rule?.split( '=' ).slice( 1 ).join( '=' ) ),
		wordpress: tag?.[ 1 ] ?? null,
		php: tag?.[ 2 ] ?? null,
		database: ( env.WORDPRESS_DB_NAME ?? '' ).replace( /\$\$/g, '$' ) || null,
		// Uploads bind to `<root>/uploads` on every site without `core`.
		root: core ? null : uploads ? path.dirname( uploads ) : null,
		core,
		sources: own.map( ( mount ) => mount.source ),
	};
}

/**
 * Reads a site's generated compose file.
 *
 * @param {string} slug Site slug.
 * @return {Object|null} Description from describe(), or null.
 */
function readGenerated( slug ) {
	const compose = readJson( path.join( siteDir( slug ), 'docker-compose.yml' ) );
	const service = compose?.services?.wordpress;

	if ( ! service ) {
		return null;
	}

	return describe( {
		image: service.image,
		labels: service.labels,
		env: service.environment,
		mounts: ( service.volumes ?? [] ).map( splitVolume ),
	} );
}

/**
 * Infers which configs could have generated a site.
 *
 * Walks up from the site's root, or for a `core` site from each mount and the
 * checkout, and keeps every config that still declares the slug. A config found
 * that way but naming other sites is someone else's.
 *
 * @param {string} slug      Site slug.
 * @param {Object} generated Description from describe().
 * @return {Object} { configPaths, guess } where guess is the best path to show.
 */
function inferOwner( slug, generated ) {
	const starts = generated.root
		? [ generated.root ]
		: [ ...generated.sources.map( ( source ) => path.dirname( source ) ), generated.core ].filter( Boolean );

	const configPaths = [
		...new Set(
			starts
				.map( ( start ) => findConfig( start ) )
				.filter( ( configPath ) => configPath && configClaims( configPath, slug ) )
		),
	];

	return { configPaths, guess: generated.root ?? generated.core };
}

/**
 * Records which checkout a site is being started from.
 *
 * Returns the other configs that still declare the slug. Each of them shares
 * this site's container, database, and state, and the caller warns about it.
 * Starting is not refused: moving a repo looks the same until its old copy is
 * deleted.
 *
 * @param {Object} site                Resolved site.
 * @param {Object} project             Loaded config.
 * @param {string} project.configPath  Path to .happy-env.json.
 * @param {string} project.repoRoot    Repo root.
 * @return {string[]} Config paths of rival owners.
 */
export function recordOwner( site, { configPath, repoRoot } ) {
	const previous = readOwner( site.slug );

	let earlier = [];
	if ( previous ) {
		earlier = [
			{ configPath: previous.configPath, repoRoot: previous.repoRoot, updatedAt: previous.updatedAt },
			...( previous.previousOwners ?? [] ),
		];
	} else {
		// No record yet, so the compose file is all that says who was here.
		const generated = readGenerated( site.slug );
		if ( generated ) {
			earlier = inferOwner( site.slug, generated ).configPaths.map( ( inferred ) => ( {
				configPath: inferred,
				repoRoot: path.dirname( inferred ),
				inferred: true,
			} ) );
		}
	}

	const seen = new Set( [ configPath ] );
	const previousOwners = [];
	for ( const owner of earlier ) {
		if ( owner.configPath && ! seen.has( owner.configPath ) ) {
			seen.add( owner.configPath );
			previousOwners.push( owner );
		}
	}
	previousOwners.splice( PREVIOUS_OWNERS_KEPT );

	const record = {
		slug: site.slug,
		configPath,
		repoRoot,
		root: site.root,
		core: site.core,
		hosts: site.hosts,
		wordpress: site.wordpress,
		php: site.php,
		updatedAt: new Date().toISOString(),
		previousOwners,
	};

	fs.mkdirSync( siteDir( site.slug ), { recursive: true } );
	fs.writeFileSync( path.join( siteDir( site.slug ), OWNER_FILE ), JSON.stringify( record, null, 2 ) + '\n' );

	return rivalsOf( record );
}

/**
 * Lists the state of every hp-site container.
 *
 * @return {Map<string, string>} Container name to Docker's state.
 */
function containerStates() {
	const { stdout } = capture( 'docker', [
		'ps',
		'-a',
		'--filter',
		`name=^${ CONTAINER_PREFIX }`,
		'--format',
		'{{.Names}}\t{{.State}}',
	] );

	return new Map(
		stdout
			.split( '\n' )
			.filter( Boolean )
			.map( ( line ) => line.split( '\t' ) )
			// `compose run` names its throwaway wp-cli containers after the
			// project. They're removed on exit, but a killed one lingers.
			.filter( ( [ name ] ) => ! name.includes( '-cli-run-' ) )
	);
}

/**
 * Describes site containers that have no state directory.
 *
 * A container outlives its state when the directory is deleted by hand. Its
 * mounts still say where it came from.
 *
 * @param {string[]} names Container names.
 * @return {Object[]} { slug, generated }
 */
function describeContainers( names ) {
	if ( ! names.length ) {
		return [];
	}

	const format =
		'{"Name":{{json .Name}},"Image":{{json .Config.Image}},"Labels":{{json .Config.Labels}},' +
		'"Env":{{json .Config.Env}},"Mounts":{{json .Mounts}}}';
	const { stdout } = capture( 'docker', [ 'inspect', '--format', format, ...names ] );

	return stdout
		.split( '\n' )
		.filter( Boolean )
		.map( ( line ) => {
			const container = JSON.parse( line );
			return {
				slug: container.Name.replace( /^\//, '' ).slice( CONTAINER_PREFIX.length ),
				generated: describe( {
					image: container.Image,
					labels: Object.entries( container.Labels ?? {} ).map( ( [ k, v ] ) => `${ k }=${ v }` ),
					env: Object.fromEntries(
						( container.Env ?? [] ).map( ( pair ) => [
							pair.slice( 0, pair.indexOf( '=' ) ),
							pair.slice( pair.indexOf( '=' ) + 1 ),
						] )
					),
					mounts: ( container.Mounts ?? [] )
						.filter( ( mount ) => mount.Type === 'bind' )
						.map( ( mount ) => ( { source: mount.Source, target: mount.Destination } ) ),
				} ),
			};
		} );
}

/**
 * Builds one site's entry from its record, or what can be inferred without one.
 *
 * @param {string}           slug      Site slug.
 * @param {Object|null}      generated Description from describe().
 * @param {Map|null}         states    Container states, or null when Docker is down.
 * @param {Object}           options   Options.
 * @param {boolean}          options.stateDir Whether ~/.happy-env/sites/<slug> exists.
 * @return {Object} Site entry.
 */
function entryFor( slug, generated, states, { stateDir } ) {
	const owner = stateDir ? readOwner( slug ) : null;
	const flags = [];
	let configPath = null;
	let project = null;
	let claims = [];

	if ( owner ) {
		configPath = owner.configPath;
		project = owner.repoRoot;

		if ( ! fs.existsSync( configPath ) ) {
			flags.push( fs.existsSync( project ) ? 'config moved' : 'checkout missing' );
		} else if ( ! configClaims( configPath, slug ) ) {
			flags.push( 'not in config' );
		}

		const rivals = rivalsOf( owner );
		if ( rivals.length ) {
			flags.push( 'ambiguous owner' );
			claims = [ configPath, ...rivals ];
		}
	} else if ( generated ) {
		const inferred = inferOwner( slug, generated );
		flags.push( 'inferred' );

		if ( inferred.configPaths.length > 1 ) {
			flags.push( 'ambiguous owner' );
			claims = inferred.configPaths;
			project = inferred.guess;
		} else if ( inferred.configPaths.length === 1 ) {
			configPath = inferred.configPaths[ 0 ];
			project = path.dirname( configPath );
		} else {
			project = inferred.guess;
			flags.push( project && fs.existsSync( project ) ? 'not in config' : 'checkout missing' );
		}
	}

	if ( ! stateDir ) {
		flags.push( 'no state dir' );
	} else if ( ! generated ) {
		flags.push( 'no compose file' );
	}

	const hosts = owner?.hosts ?? generated?.hosts ?? [];
	const container = `${ CONTAINER_PREFIX }${ slug }`;
	let state = 'unknown';
	if ( states ) {
		const raw = states.get( container );
		state = ! raw ? 'no container' : raw === 'running' ? 'running' : [ 'exited', 'created', 'dead' ].includes( raw ) ? 'stopped' : raw;
	}

	return {
		slug,
		url: hosts.length ? `https://${ hosts[ 0 ] }` : null,
		hosts,
		project,
		configPath,
		database: generated?.database ?? slug,
		container,
		state,
		owner: owner ? 'recorded' : generated ? 'inferred' : 'unknown',
		wordpress: owner?.wordpress ?? generated?.wordpress ?? null,
		php: owner?.php ?? generated?.php ?? null,
		core: owner ? owner.core ?? null : generated?.core ?? null,
		updatedAt: owner?.updatedAt ?? null,
		claims,
		flags,
	};
}

/**
 * Lists every site on this machine, stopped or running.
 *
 * Reads the state directory, and asks Docker only for container state. With
 * Docker down every state is `unknown` and the rest still answers.
 *
 * @param {Object}  options        Options.
 * @param {boolean} options.docker Whether Docker answers.
 * @return {Object[]} Site entries, by slug.
 */
export function knownSites( { docker } ) {
	const states = docker ? containerStates() : null;

	const slugs = fs.existsSync( SITES_DIR )
		? fs
				.readdirSync( SITES_DIR, { withFileTypes: true } )
				.filter( ( entry ) => entry.isDirectory() )
				.map( ( entry ) => entry.name )
		: [];

	const sites = slugs.map( ( slug ) => entryFor( slug, readGenerated( slug ), states, { stateDir: true } ) );

	if ( states ) {
		const orphans = [ ...states.keys() ].filter(
			( name ) => ! slugs.includes( name.slice( CONTAINER_PREFIX.length ) )
		);
		// The name alone doesn't make it ours; the image tag does.
		for ( const { slug, generated } of describeContainers( orphans ) ) {
			if ( generated.wordpress ) {
				sites.push( entryFor( slug, generated, states, { stateDir: false } ) );
			}
		}
	}

	return sites.sort( ( a, b ) => a.slug.localeCompare( b.slug ) );
}

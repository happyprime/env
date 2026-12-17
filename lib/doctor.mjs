/**
 * Read-only diagnostics for the machine, the shared services, and a project's
 * sites.
 *
 * Every check reports `{ id, status, message, fix }`, where status is pass,
 * fail, warn, or skip and `fix` is the next step to take. A check whose
 * prerequisite did not pass is skipped with the reason, never failed, so one
 * missing dependency reads as one failure rather than twenty.
 */

import { X509Certificate } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';

import { CERT_FILE, caFingerprint, certExists, readCoverage } from './cert.mjs';
import { MYSQL_PASSWORD, MYSQL_USER, siteDir } from './compose.mjs';
import { CONFIG_FILE, findConfig, loadConfig } from './config.mjs';
import { capture } from './docker.mjs';
import { MACHINE_CONFIG_FILE, machineConfig } from './machine.mjs';
import { configClaims, knownSites, readOwner } from './registry.mjs';
import {
	MAILPIT_CONTAINER,
	MYSQL_CONTAINER,
	PLIST,
	PROXY_CONTAINER,
	bindAddressReady,
	hostPortHolder,
	mailHostFor,
	portConflict,
	runningMailHost,
} from './services.mjs';

const pass = ( message ) => ( { status: 'pass', message, fix: null } );
const fail = ( message, fix ) => ( { status: 'fail', message, fix } );
const warn = ( message, fix ) => ( { status: 'warn', message, fix } );
const skip = ( message ) => ( { status: 'skip', message, fix: null } );

const firstLine = ( text ) => text.split( '\n' ).find( Boolean ) ?? '';

/**
 * Creates a runner that records checks and skips those whose prerequisites failed.
 *
 * @return {Object} { checks, get, run }
 */
function runner() {
	const checks = [];
	const results = new Map();

	// The failed check behind each skip, so a skip three levels down still
	// names what to fix rather than the skip before it.
	const causes = new Map();

	return {
		checks,
		get: ( key ) => results.get( key ),
		/**
		 * Runs one check unless a prerequisite failed or was skipped.
		 *
		 * @param {string}   key            Unique key other checks name in `needs`.
		 * @param {Object}   meta           { id, scope, site, host, needs }.
		 * @param {Function} check          Returns, or resolves to, a result.
		 * @return {Promise<Object>} The recorded check.
		 */
		async run( key, { needs = [], ...meta }, check ) {
			const blocker = needs
				.map( ( need ) => results.get( need ) )
				.find( ( result ) => result && ( result.status === 'fail' || result.status === 'skip' ) );

			let result;
			if ( blocker ) {
				const cause = causes.get( blocker ) ?? blocker;
				const which = cause.host ?? cause.site;
				result = skip( `${ cause.id }${ which ? ` (${ which })` : '' } ${ cause.status === 'fail' ? 'failed' : 'was skipped' }.` );
				causes.set( result, cause );
			} else {
				try {
					result = await check();
				} catch ( error ) {
					result = fail( error.message, null );
				}
			}

			const entry = { ...meta, ...result };
			if ( causes.has( result ) ) {
				causes.set( entry, causes.get( result ) );
			}
			results.set( key, entry );
			checks.push( entry );
			return entry;
		},
	};
}

/**
 * Returns whether a running version satisfies a requested one.
 *
 * A requested `7.1` matches `7.1.3`, and a pinned `7.1.0` matches the `7.1`
 * WordPress reports for a .0 release.
 *
 * @param {string} requested Version as configured.
 * @param {string} actual    Version reported by the container.
 * @return {boolean|null} Null when the request isn't a version number (`beta`, `latest`).
 */
export function versionMatches( requested, actual ) {
	if ( ! /^\d+(\.\d+)*$/.test( String( requested ) ) ) {
		return null;
	}

	const want = String( requested ).split( '.' ).map( Number );
	const have = ( actual.match( /^[\d.]+/ )?.[ 0 ] ?? '' ).split( '.' ).map( Number );

	return want.every( ( part, index ) => part === ( have[ index ] ?? 0 ) );
}

/**
 * Reads the WordPress and PHP versions a running site container actually has.
 *
 * WordPress comes from the core in the container, not the image tag: the core
 * volume keeps whatever was copied in when it was created.
 *
 * @param {string} container Container name.
 * @return {Object} { wordpress, php, error }
 */
export function runningVersions( container ) {
	const wordpress = capture( 'docker', [
		'exec',
		container,
		'php',
		'-r',
		'include "/var/www/html/wp-includes/version.php"; echo $wp_version;',
	] );
	const php = capture( 'docker', [ 'exec', container, 'php', '-r', 'echo PHP_VERSION;' ] );

	return {
		wordpress: wordpress.code === 0 && wordpress.stdout ? wordpress.stdout : null,
		php: php.code === 0 && php.stdout ? php.stdout : null,
		error: firstLine( wordpress.stderr || php.stderr ),
	};
}

/**
 * Reads a container's state.
 *
 * @param {string} name Container name.
 * @return {string|null} Docker's state, or null when there's no such container.
 */
function containerState( name ) {
	const { code, stdout } = capture( 'docker', [ 'inspect', '--format', '{{.State.Status}}', name ] );
	return code === 0 ? stdout : null;
}

/**
 * Opens a TLS connection and returns the certificate the other end presents.
 *
 * @param {string} address    Address to connect to.
 * @param {string} servername SNI name to send.
 * @return {Promise<Object>} { fingerprint } or { error }.
 */
function tlsProbe( address, servername ) {
	return new Promise( ( resolve ) => {
		const socket = tls.connect( { host: address, port: 443, servername, rejectUnauthorized: false } );
		socket.setTimeout( 3000 );
		socket.once( 'secureConnect', () => {
			resolve( { fingerprint: socket.getPeerX509Certificate()?.fingerprint256 } );
			socket.end();
		} );
		socket.once( 'timeout', () => {
			socket.destroy();
			resolve( { error: 'timed out' } );
		} );
		socket.once( 'error', ( error ) => resolve( { error: error.code ?? error.message } ) );
	} );
}

/**
 * Requests a site's front page over HTTPS, trusting only mkcert's root.
 *
 * @param {string} host Hostname.
 * @param {Buffer} ca   mkcert's root certificate.
 * @return {Promise<Object>} { status, type } or { error }.
 */
function httpsProbe( host, ca ) {
	return new Promise( ( resolve ) => {
		const request = https.request(
			{ host, path: '/', method: 'GET', ca, headers: { 'user-agent': 'happyprime-env doctor' } },
			( response ) => {
				resolve( { status: response.statusCode, type: response.headers[ 'content-type' ] ?? '' } );
				response.destroy();
			}
		);
		request.setTimeout( 5000, () => request.destroy( new Error( 'timed out' ) ) );
		request.once( 'error', ( error ) => resolve( { error: error.code ?? error.message } ) );
		request.end();
	} );
}

/**
 * Finds what keeps the proxy off :443, for a fix line.
 *
 * @return {string|null} A sentence naming it, or null.
 */
function portHolder() {
	const container = portConflict();
	if ( container ) {
		return `${ container } also publishes 80/443. Stop it: docker stop ${ container }`;
	}

	const holder = hostPortHolder();
	if ( holder ) {
		return `${ holder.name } (pid ${ holder.pid }) is listening on 80/443. Stop it, then run \`happyprime-env start\` in a project.`;
	}

	return null;
}

/**
 * Lists a site's configured sources that don't exist, from raw config.
 *
 * Works on the raw JSON so a config that fails to load because of a missing
 * source still names it. Mirrors what resolveSite() in config.mjs reads.
 *
 * @param {Object} site     Site entry as written.
 * @param {Object} raw      Whole config as written.
 * @param {string} repoRoot Repo root.
 * @return {Object} { missing, dangling } as lists of paths relative to the repo.
 */
function sourceProblems( site, raw, repoRoot ) {
	const missing = [];
	const dangling = [];
	const show = ( file ) => path.relative( repoRoot, file ) || '.';

	const root = site.root ? path.resolve( repoRoot, site.root ) : repoRoot;
	if ( ! fs.existsSync( root ) ) {
		return { missing: [ show( root ) ], dangling };
	}

	const core = site.core ?? raw.core;
	if ( core && ! fs.existsSync( path.join( path.resolve( repoRoot, core ), 'wp-settings.php' ) ) ) {
		missing.push( `${ show( path.resolve( repoRoot, core ) ) } (no wp-settings.php)` );
	}

	for ( const source of Object.keys( site.mounts ?? raw.mounts ?? {} ) ) {
		if ( ! fs.existsSync( path.resolve( root, source ) ) ) {
			missing.push( show( path.resolve( root, source ) ) );
		}
	}

	if ( core ) {
		return { missing, dangling };
	}

	const themes = site.themes ?? raw.themes;
	const plugins = site.plugins ?? raw.plugins;

	for ( const ref of themes ?? [] ) {
		const file = path.resolve( root, ref.includes( '/' ) ? ref : path.join( 'themes', ref ) );
		if ( ! fs.existsSync( file ) ) {
			missing.push( show( file ) );
		}
	}

	for ( const ref of ( plugins ?? [] ).filter( ( p ) => p.startsWith( '.' ) || p.startsWith( '/' ) ) ) {
		if ( ! fs.existsSync( path.resolve( root, ref ) ) ) {
			missing.push( show( path.resolve( root, ref ) ) );
		}
	}

	// A dangling symlink in a discovered directory stops the config loading
	// with a bare ENOENT, which names the link but not why it matters.
	const discovered = [
		themes ? null : path.join( root, 'themes' ),
		plugins ? null : path.join( root, 'plugins' ),
		path.resolve( root, site.muPlugins ?? raw.muPlugins ?? './mu-plugins' ),
	].filter( Boolean );

	for ( const dir of discovered ) {
		if ( ! fs.existsSync( dir ) ) {
			continue;
		}
		for ( const name of fs.readdirSync( dir ) ) {
			const file = path.join( dir, name );
			if ( fs.lstatSync( file ).isSymbolicLink() && ! fs.existsSync( file ) ) {
				dangling.push( show( file ) );
			}
		}
	}

	return { missing, dangling };
}

/**
 * Finds the project to check: the one around `cwd`, or a named site's.
 *
 * Outside a project, a named site is looked up in the state directory, so
 * `doctor blog` works from anywhere once `blog` has been started.
 *
 * @param {string}      cwd  Directory to search from.
 * @param {string|null} slug Site named on the command line.
 * @return {Object} { state: 'found'|'none'|'invalid', source, configPath, raw, config, error }
 */
function locateProject( cwd, slug ) {
	let configPath = findConfig( cwd );
	let source = 'cwd';

	if ( ! configPath && slug ) {
		const known = readOwner( slug )?.configPath ?? knownSites( { docker: false } ).find( ( s ) => s.slug === slug )?.configPath;
		if ( known && fs.existsSync( known ) ) {
			configPath = known;
			source = 'registry';
		}
	}

	if ( ! configPath ) {
		return { state: 'none', source, configPath: null };
	}

	let raw;
	try {
		raw = JSON.parse( fs.readFileSync( configPath, 'utf8' ) );
	} catch ( error ) {
		return { state: 'invalid', source, configPath, error: `${ configPath } is not valid JSON: ${ error.message }` };
	}

	try {
		return { state: 'found', source, configPath, raw, config: loadConfig( path.dirname( configPath ) ) };
	} catch ( error ) {
		return { state: 'invalid', source, configPath, raw, error: error.message };
	}
}

/**
 * Lists a raw config's site entries, as loadConfig() would key them.
 *
 * @param {Object} raw        Config as written.
 * @param {string} configPath Path to the config.
 * @return {Array[]} [ slug, entry ] pairs.
 */
function rawSites( raw, configPath ) {
	if ( raw.altis ) {
		return [];
	}
	return raw.sites
		? Object.entries( raw.sites )
		: [ [ path.basename( path.dirname( configPath ) ), raw ] ];
}

/**
 * Runs every check that applies here.
 *
 * @param {Object}      options      Options.
 * @param {string}      options.cwd  Directory to find a project from.
 * @param {string|null} options.site One site to check, or null for all.
 * @return {Promise<Object>} { ok, summary, project, checks }
 */
export async function runDoctor( { cwd = process.cwd(), site: only = null } = {} ) {
	const r = runner();
	const project = locateProject( cwd, only );

	// Validate the site name before any check runs, so a typo is an error
	// rather than a report about nothing.
	const entries = project.raw ? rawSites( project.raw, project.configPath ) : [];
	if ( only ) {
		if ( project.state === 'none' ) {
			throw new Error(
				`No ${ CONFIG_FILE } here, and no record of a site named "${ only }". \`happyprime-env list\` shows known sites.`
			);
		}
		if ( project.raw && ! entries.some( ( [ slug ] ) => slug === only ) ) {
			throw new Error(
				`No site "${ only }" in ${ project.configPath }. Available: ${ entries.map( ( [ slug ] ) => slug ).join( ', ' ) }`
			);
		}
	}

	const selected = entries.filter( ( [ slug ] ) => ! only || slug === only );
	const sites = ( project.config?.sites ?? [] ).filter( ( site ) => ! only || site.slug === only );
	const hosts = project.config?.altis?.hosts ?? sites.flatMap( ( site ) => site.hosts );

	// Machine.
	const machine = { scope: 'machine' };
	let bindAddress = null;
	let caRoot = null;

	await r.run( 'docker.cli', { id: 'docker.cli', ...machine }, () => {
		const { code, stdout } = capture( 'docker', [ '--version' ] );
		return code === 0
			? pass( stdout )
			: fail( 'The docker CLI is not on PATH.', 'Install Docker Desktop, OrbStack, or Colima.' );
	} );

	await r.run( 'docker.daemon', { id: 'docker.daemon', needs: [ 'docker.cli' ], ...machine }, () => {
		const { code, stdout, stderr } = capture( 'docker', [ 'info', '--format', '{{.ServerVersion}}' ] );
		return code === 0 && stdout
			? pass( `Docker ${ stdout } is answering.` )
			: fail( `Docker isn't answering: ${ firstLine( stderr ) || 'no reply' }`, 'Start Docker Desktop, OrbStack, or Colima.' );
	} );

	await r.run( 'docker.compose', { id: 'docker.compose', needs: [ 'docker.cli' ], ...machine }, () => {
		const { code, stdout } = capture( 'docker', [ 'compose', 'version', '--short' ] );
		return code === 0
			? pass( `Compose ${ stdout }.` )
			: fail( '`docker compose` is not available.', 'Install the Compose plugin, or a Docker that bundles it.' );
	} );

	await r.run( 'mkcert', { id: 'mkcert', ...machine }, () => {
		const { code, stdout } = capture( 'mkcert', [ '-CAROOT' ] );
		if ( code !== 0 ) {
			return fail( 'mkcert is not on PATH.', 'Install it: https://github.com/FiloSottile/mkcert#installation' );
		}
		caRoot = path.join( stdout, 'rootCA.pem' );
		return pass( `CA root directory is ${ stdout }.` );
	} );

	await r.run( 'mkcert.ca', { id: 'mkcert.ca', needs: [ 'mkcert' ], ...machine }, () => {
		if ( ! fs.existsSync( caRoot ) ) {
			return fail( `${ caRoot } does not exist, so nothing trusts the certificate.`, 'mkcert -install' );
		}

		// The file existing says mkcert made a root, not that the system trusts
		// it. macOS can answer that; elsewhere the file is the best available.
		if ( process.platform === 'darwin' ) {
			const { code } = capture( 'security', [ 'verify-cert', '-c', caRoot ] );
			if ( code !== 0 ) {
				return fail( `${ caRoot } exists but the system keychain doesn't trust it.`, 'mkcert -install' );
			}
			return pass( 'mkcert root CA exists and the system keychain trusts it.' );
		}

		return pass( `${ caRoot } exists.` );
	} );

	await r.run( 'machine-config', { id: 'machine-config', ...machine }, () => {
		try {
			bindAddress = machineConfig().bindAddress;
		} catch ( error ) {
			return fail( error.message, `Fix the JSON in ${ MACHINE_CONFIG_FILE }, or delete it to use the defaults.` );
		}
		return pass(
			fs.existsSync( MACHINE_CONFIG_FILE )
				? `${ MACHINE_CONFIG_FILE } parses; the proxy binds ${ bindAddress }.`
				: `No ${ MACHINE_CONFIG_FILE }; defaults apply and the proxy binds ${ bindAddress }.`
		);
	} );

	await r.run( 'bind-address', { id: 'bind-address', needs: [ 'machine-config' ], ...machine }, () =>
		bindAddressReady( bindAddress )
			? pass( `${ bindAddress } is bindable.` )
			: fail(
					`The ${ bindAddress } loopback alias is missing, so the proxy can't bind.`,
					`sudo ifconfig lo0 alias ${ bindAddress } up  (or install ${ PLIST } to keep it across reboots; see the README)`
			  )
	);

	let certificate = null;
	await r.run( 'cert', { id: 'cert', ...machine }, () => {
		if ( ! certExists() ) {
			return fail( `No certificate at ${ CERT_FILE }.`, 'Run `happyprime-env start` in a project; it issues one.' );
		}

		certificate = new X509Certificate( fs.readFileSync( CERT_FILE ) );
		const names = certificate.subjectAltName?.replace( /DNS:/g, '' ) ?? 'no names';

		if ( new Date( certificate.validTo ) < new Date() ) {
			return fail( `The certificate expired on ${ certificate.validTo }.`, '`happyprime-env cert` reissues it.' );
		}

		// A new mkcert root leaves this certificate signed by one nothing trusts.
		const coverage = readCoverage();
		let ca = null;
		try {
			ca = caFingerprint();
		} catch {
			// mkcert's own checks above already say what's wrong.
		}
		if ( ca && coverage?.ca && coverage.ca !== ca ) {
			return fail( "The certificate was signed by an mkcert root that isn't this machine's current one.", '`happyprime-env cert` reissues it.' );
		}

		return pass( `Covers ${ names }; valid until ${ certificate.validTo }.` );
	} );

	for ( const [ id, container, label ] of [
		[ 'proxy', PROXY_CONTAINER, 'proxy' ],
		[ 'mysql', MYSQL_CONTAINER, 'MariaDB' ],
		[ 'mailpit', MAILPIT_CONTAINER, 'Mailpit' ],
	] ) {
		await r.run( id, { id, needs: [ 'docker.daemon' ], ...machine }, () => {
			const state = containerState( container );
			if ( state === 'running' ) {
				const inbox = id === 'mailpit' ? runningMailHost() : null;
				return pass( `${ container } is running${ inbox ? `; inbox at https://${ inbox }` : '' }.` );
			}
			return fail(
				`${ container } is ${ state ?? 'missing' }, so no site has a ${ label }.`,
				'Run `happyprime-env start` in any project; it starts the shared services.'
			);
		} );
	}

	await r.run( 'mysql.ping', { id: 'mysql.ping', needs: [ 'mysql' ], ...machine }, () => {
		const { code, stdout, stderr } = capture( 'docker', [
			'exec',
			MYSQL_CONTAINER,
			'mariadb-admin',
			`-u${ MYSQL_USER }`,
			`-p${ MYSQL_PASSWORD }`,
			'ping',
		] );
		return code === 0
			? pass( `MariaDB answers: ${ stdout }` )
			: fail( `MariaDB is running but not answering: ${ firstLine( stderr ) }`, `docker logs ${ MYSQL_CONTAINER }` );
	} );

	await r.run( 'proxy.listen', { id: 'proxy.listen', needs: [ 'proxy', 'machine-config' ], ...machine }, async () => {
		const published = capture( 'docker', [ 'port', PROXY_CONTAINER, '443' ] ).stdout.split( '\n' ).filter( Boolean );
		if ( ! published.includes( `${ bindAddress }:443` ) ) {
			return fail(
				`The proxy publishes 443 on ${ published.join( ', ' ) || 'nothing' }, not ${ bindAddress }. The bind address changed after it started.`,
				'Run `happyprime-env services stop`, then `happyprime-env start` in a project.'
			);
		}

		let servername = hosts[ 0 ];
		if ( ! servername ) {
			try {
				servername = mailHostFor();
			} catch {
				servername = 'mail.localhost';
			}
		}

		const probe = await tlsProbe( bindAddress, servername );
		if ( probe.error ) {
			return fail(
				`Nothing answered TLS on ${ bindAddress }:443 (${ probe.error }).`,
				portHolder() ?? `docker logs ${ PROXY_CONTAINER }`
			);
		}

		// Under OrbStack another stack's proxy can answer on this address
		// while ours runs healthy and unreachable. Its certificate gives it away.
		if ( certificate && probe.fingerprint !== certificate.fingerprint256 ) {
			return fail(
				`Something answered on ${ bindAddress }:443 with a certificate that isn't ${ CERT_FILE }.`,
				portHolder() ?? `The proxy may not have loaded a reissued certificate: docker restart ${ PROXY_CONTAINER }`
			);
		}

		return pass( `The proxy answers on ${ bindAddress }:443 with this machine's certificate.` );
	} );

	// Project.
	const scope = { scope: 'project' };

	await r.run( 'config', { id: 'config', ...scope }, () => {
		if ( project.state === 'none' ) {
			return skip( `No ${ CONFIG_FILE } here or in any parent directory; checked the machine and shared services only.` );
		}
		if ( project.state === 'invalid' ) {
			return fail( project.error, `Fix ${ project.configPath }.` );
		}
		const from = project.source === 'registry' ? ` (found from ${ only }'s state)` : '';
		if ( project.config.altis ) {
			return pass( `${ project.configPath }${ from } is an Altis project; Local Server owns its sites.` );
		}
		return pass( `${ project.configPath }${ from } declares ${ project.config.sites.map( ( s ) => s.slug ).join( ', ' ) }.` );
	} );

	await r.run( 'cert.hosts', { id: 'cert.hosts', needs: [ 'config', 'cert' ], ...scope }, () => {
		const missing = hosts.filter( ( host ) => ! certificate.checkHost( host ) );
		return missing.length
			? fail(
					`The certificate doesn't cover ${ missing.join( ', ' ) }.`,
					'`happyprime-env start` reissues it to cover them; `happyprime-env cert` does only that.'
			  )
			: pass( `The certificate covers ${ hosts.join( ', ' ) || 'no hosts' }.` );
	} );

	const docker = r.get( 'docker.daemon' ).status === 'pass';
	const registry = project.state === 'found' && sites.length ? knownSites( { docker } ) : [];
	let ca = null;
	if ( r.get( 'mkcert.ca' ).status === 'pass' ) {
		ca = fs.readFileSync( caRoot );
	}

	// Sources are checked from the raw config, so they're reported even when a
	// missing one is what stops the config from loading.
	for ( const [ slug, entry ] of selected ) {
		await r.run( `${ slug }:mounts`, { id: 'mounts', scope: 'site', site: slug }, () => {
			const { missing, dangling } = sourceProblems( entry, project.raw, path.dirname( project.configPath ) );
			if ( ! missing.length && ! dangling.length ) {
				return pass( 'Every configured source exists.' );
			}

			const fixes = [];
			if ( missing.some( ( file ) => file.includes( 'vendor' ) ) ) {
				fixes.push( 'Run `composer install`.' );
			}
			if ( missing.some( ( file ) => ! file.includes( 'vendor' ) ) ) {
				fixes.push( `Create what's missing, or fix the paths in ${ CONFIG_FILE }.` );
			}
			if ( dangling.length ) {
				fixes.push( 'Check out what the symlinks point to, or remove them.' );
			}

			return fail(
				[
					missing.length ? `Missing: ${ missing.join( ', ' ) }.` : '',
					dangling.length ? `Symlinks to nothing: ${ dangling.join( ', ' ) }.` : '',
				].filter( Boolean ).join( ' ' ),
				fixes.join( ' ' )
			);
		} );
	}

	for ( const site of sites ) {
		const meta = { scope: 'site', site: site.slug };
		const key = ( id, host ) => [ site.slug, id, host ].filter( Boolean ).join( ':' );
		const container = `hp-site-${ site.slug }`;
		let running = false;
		let versions = null;
		const actual = () => ( versions ??= runningVersions( container ) );

		await r.run( key( 'claims' ), { id: 'claims', needs: [ 'config' ], ...meta }, () => {
			const known = registry.find( ( s ) => s.slug === site.slug );
			const claimers = [ ...new Set( [ known?.configPath, ...( known?.claims ?? [] ) ] ) ].filter(
				( other ) => other && other !== project.configPath && fs.existsSync( other ) && configClaims( other, site.slug )
			);

			if ( claimers.length ) {
				return fail(
					`${ claimers.join( ', ' ) } also declares "${ site.slug }". Both share container ${ container }, database ${ site.slug }, and ${ siteDir( site.slug ) }; whichever starts last takes them over.`,
					'Rename the site in one of the configs: its key under "sites", or the repo directory for a single "host".'
				);
			}

			const shared = registry.filter(
				( other ) => other.slug !== site.slug && other.hosts.some( ( host ) => site.hosts.includes( host ) )
			);
			if ( shared.length ) {
				const both = shared.some( ( other ) => other.state === 'running' ) && known?.state === 'running';
				const names = shared.map( ( other ) => `${ other.slug } (${ other.project ?? 'unknown checkout' })` ).join( ', ' );
				return ( both ? fail : warn )(
					`${ names } also routes ${ site.hosts.filter( ( h ) => shared.some( ( o ) => o.hosts.includes( h ) ) ).join( ', ' ) }. Two running sites on one host leave the proxy to pick either.`,
					'Give one of them another host, or `happyprime-env destroy` the stale one from its checkout.'
				);
			}

			if ( known?.configPath && known.configPath !== project.configPath ) {
				return warn(
					`Last started from ${ known.configPath }, which no longer declares it.`,
					`\`happyprime-env start ${ site.slug }\` takes it over.`
				);
			}

			return pass( 'No other project claims this slug or its hosts.' );
		} );

		await r.run( key( 'container' ), { id: 'container', needs: [ 'docker.daemon' ], ...meta }, () => {
			const state = containerState( container );
			running = state === 'running';
			if ( running ) {
				return pass( `${ container } is running.` );
			}
			return warn(
				state ? `${ container } is ${ [ 'exited', 'created' ].includes( state ) ? 'stopped' : state }.` : `There is no ${ container } container yet.`,
				`happyprime-env start ${ site.slug }`
			);
		} );

		await r.run( key( 'generated' ), { id: 'generated', ...meta }, () => {
			const file = path.join( siteDir( site.slug ), 'docker-compose.yml' );
			if ( ! fs.existsSync( file ) ) {
				return warn( 'Never started on this machine; there is no compose file.', `happyprime-env start ${ site.slug }` );
			}

			const service = JSON.parse( fs.readFileSync( file, 'utf8' ) ).services?.wordpress ?? {};
			const tag = service.image?.match( /^wordpress:(.+)-php(\d+\.\d+)-apache$/ );
			const rule = ( service.labels ?? [] ).find( ( label ) => label.includes( '.rule=' ) ) ?? '';
			const routed = [ ...rule.matchAll( /Host\(`([^`]+)`\)/g ) ].map( ( m ) => m[ 1 ] );

			const drift = [];
			if ( tag?.[ 1 ] !== String( site.wordpress ) ) {
				drift.push( `WordPress ${ tag?.[ 1 ] } (config says ${ site.wordpress })` );
			}
			if ( tag?.[ 2 ] !== String( site.php ) ) {
				drift.push( `PHP ${ tag?.[ 2 ] } (config says ${ site.php })` );
			}
			if ( routed.join( ' ' ) !== site.hosts.join( ' ' ) ) {
				drift.push( `hosts ${ routed.join( ', ' ) } (config says ${ site.hosts.join( ', ' ) })` );
			}

			return drift.length
				? warn( `The compose file doesn't match the config: ${ drift.join( '; ' ) }.`, `\`happyprime-env start ${ site.slug }\` regenerates it.` )
				: pass( `The compose file matches the config (${ service.image }).` );
		} );

		await r.run( key( 'wordpress' ), { id: 'wordpress', needs: [ 'docker.daemon' ], ...meta }, () => {
			if ( ! running ) {
				return skip( 'Not running.' );
			}

			const { wordpress, error } = actual();
			if ( ! wordpress ) {
				return fail( `Couldn't read $wp_version in ${ container }: ${ error || 'no output' }`, `docker logs ${ container }` );
			}

			if ( site.core ) {
				return pass( `Running ${ wordpress } from the checkout at ${ site.core }; "wordpress" (${ site.wordpress }) only picks the image's PHP and Apache.` );
			}

			const match = versionMatches( site.wordpress, wordpress );
			if ( match === false ) {
				return fail(
					`Requested ${ site.wordpress }, running ${ wordpress }.`,
					r.get( key( 'generated' ) ).status === 'warn'
						? `\`happyprime-env start ${ site.slug }\` recreates the container from the config.`
						: `The core volume holds another release. \`happyprime-env destroy ${ site.slug }\` and start again picks it up; destroy drops the database too.`
				);
			}
			return pass( `Requested ${ site.wordpress }, running ${ wordpress }.` );
		} );

		await r.run( key( 'php' ), { id: 'php', needs: [ 'docker.daemon' ], ...meta }, () => {
			if ( ! running ) {
				return skip( 'Not running.' );
			}

			const { php, error } = actual();
			if ( ! php ) {
				return fail( `Couldn't read PHP_VERSION in ${ container }: ${ error || 'no output' }`, `docker logs ${ container }` );
			}

			return versionMatches( site.php, php ) === false
				? fail( `Requested ${ site.php }, running ${ php }.`, `\`happyprime-env start ${ site.slug }\` recreates the container from the config.` )
				: pass( `Requested ${ site.php }, running ${ php }.` );
		} );

		for ( const host of site.hosts ) {
			const hostMeta = { ...meta, host };

			await r.run( key( 'dns', host ), { id: 'dns', needs: [ 'machine-config' ], ...hostMeta }, async () => {
				let addresses;
				try {
					addresses = ( await dns.promises.lookup( host, { all: true } ) ).map( ( a ) => a.address );
				} catch ( error ) {
					return fail(
						`${ host } doesn't resolve (${ error.code ?? error.message }).`,
						`Add a DNS record pointing at ${ bindAddress }, or this line to /etc/hosts: ${ bindAddress } ${ host }`
					);
				}

				return addresses.includes( bindAddress )
					? pass( `${ host } resolves to ${ bindAddress }.` )
					: fail(
							`${ host } resolves to ${ addresses.join( ', ' ) }, not the proxy at ${ bindAddress }.`,
							`Point its DNS at ${ bindAddress }, or add this line to /etc/hosts: ${ bindAddress } ${ host }`
					  );
			} );

			await r.run(
				key( 'https', host ),
				{ id: 'https', needs: [ key( 'dns', host ), 'mkcert.ca', 'proxy.listen' ], ...hostMeta },
				async () => {
					if ( ! running ) {
						return skip( 'Not running.' );
					}

					const probe = await httpsProbe( host, ca );
					if ( probe.error ) {
						return fail(
							`https://${ host }/ from this machine failed: ${ probe.error }.`,
							/CERT|SELF_SIGNED|UNABLE_TO|ALTNAME/.test( probe.error )
								? '`happyprime-env cert` reissues the certificate; `docker restart hp-proxy` loads it.'
								: `docker logs ${ PROXY_CONTAINER }`
						);
					}

					// Traefik's own 404 is plain text; WordPress's is a page.
					if ( probe.status === 404 && probe.type.startsWith( 'text/plain' ) ) {
						return fail(
							`https://${ host }/ reached the proxy, which has no route for it.`,
							`\`happyprime-env start ${ site.slug }\` recreates the container with its routing labels.`
						);
					}
					if ( probe.status === 502 || probe.status === 504 ) {
						return fail( `The proxy couldn't reach ${ container } (${ probe.status }).`, `docker logs ${ container }` );
					}
					if ( probe.status >= 500 ) {
						return warn( `https://${ host }/ answered ${ probe.status }.`, `docker logs ${ container }` );
					}
					return pass( `https://${ host }/ answered ${ probe.status } from this machine.` );
				}
			);
		}

		// WordPress's loopback requests (Site Health, spawning WP-Cron) go to
		// its own URL from inside the container, which is a different path from
		// the browser's. Only the canonical host is its own URL.
		await r.run( key( 'loopback', site.host ), { id: 'loopback', needs: [ 'docker.daemon' ], ...meta, host: site.host }, () => {
			if ( ! running ) {
				return skip( 'Not running.' );
			}

			if ( capture( 'docker', [ 'exec', container, 'sh', '-c', 'command -v curl' ] ).code !== 0 ) {
				return skip( `${ container } has no curl to test with.` );
			}

			const resolved = capture( 'docker', [ 'exec', container, 'getent', 'hosts', site.host ] ).stdout.split( /\s+/ )[ 0 ];

			// -k because WordPress skips certificate checks on its own loopback
			// requests; this asks whether the request connects, as WordPress's does.
			const { code, stdout, stderr } = capture( 'docker', [
				'exec',
				container,
				'curl',
				'-sS',
				'-k',
				'-o',
				'/dev/null',
				'-w',
				'%{http_code}',
				'--max-time',
				'5',
				`https://${ site.host }/`,
			] );

			if ( code === 0 && stdout !== '000' ) {
				return pass( `From inside ${ container }, https://${ site.host }/ answered ${ stdout }.` );
			}

			const message =
				`From inside ${ container }, https://${ site.host }/ failed: ${ firstLine( stderr ) || stdout }. ` +
				`There, ${ site.host } resolves to ${ resolved || 'nothing' }. The browser goes from this machine to the proxy; ` +
				'WordPress loopback requests (Site Health, WP-Cron from page loads) go from the container, so one can work while the other fails.';

			// A loopback address inside the container is the container itself,
			// where nothing listens on 443: the known gap in the README.
			return /^127\./.test( resolved ?? '' )
				? warn(
						message,
						`Expected until loopback routing lands; see "Loopback over HTTPS" in the README. Run due events with: happyprime-env cli ${ site.slug } cron event run --due-now`
				  )
				: fail( message, `docker logs ${ PROXY_CONTAINER }` );
		} );
	}

	const summary = { pass: 0, fail: 0, warn: 0, skip: 0 };
	for ( const check of r.checks ) {
		summary[ check.status ]++;
	}

	return {
		ok: summary.fail === 0,
		summary,
		project: {
			state: project.state,
			configPath: project.configPath,
			source: project.configPath ? project.source : null,
			...( project.error ? { error: project.error } : {} ),
		},
		checks: r.checks,
	};
}

/**
 * Formats a doctor report as aligned plain text.
 *
 * @param {Object} report From runDoctor().
 * @return {string} Text to print.
 */
export function formatDoctor( report ) {
	const width = Math.max( ...report.checks.map( ( check ) => check.id.length ) );
	const out = [];
	let heading = null;

	for ( const check of report.checks ) {
		const section =
			check.scope === 'machine'
				? 'Machine'
				: check.scope === 'project'
				? `Project${ report.project.configPath ? `  ${ report.project.configPath }` : '' }`
				: `Site ${ check.site }`;

		if ( section !== heading ) {
			out.push( `${ out.length ? '\n' : '' }${ section }` );
			heading = section;
		}

		out.push( `  ${ check.status.padEnd( 4 ) }  ${ check.id.padEnd( width ) }  ${ check.message }` );
		if ( check.fix ) {
			out.push( `  ${ ' '.repeat( 4 ) }  ${ ' '.repeat( width ) }  → ${ check.fix }` );
		}
	}

	const { summary } = report;
	out.push(
		`\n${ summary.fail } failed, ${ summary.warn } warning${ summary.warn === 1 ? '' : 's' }, ${ summary.skip } skipped, ${ summary.pass } passed.`
	);

	return out.join( '\n' );
}

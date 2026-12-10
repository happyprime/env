<?php
/**
 * Local site defaults
 *
 * Keeps a local copy of a production database from acting as production, and
 * makes the site easier to work on. Mounted into every site by @happyprime/env,
 * outside wp-content so that a site bringing its own core can load it too. The
 * mu-plugin in this directory hooks these on sites running the image's core,
 * and services/php/prepend.php on the others. Including this file needs nothing
 * from WordPress.
 */

/**
 * Lists the filters this file provides, as arguments to add_filter().
 *
 * Each runs last, so a plugin or a site's own mu-plugin can't undo it.
 *
 * @return array<int, array{0: string, 1: callable-string, 2: int, 3: int}>
 */
function hp_env_local_filters() {
	return array(
		array( 'http_request_host_is_external', 'hp_env_host_is_external', PHP_INT_MAX, 2 ),
		array( 'auth_cookie_expiration', 'hp_env_auth_cookie_expiration', PHP_INT_MAX, 1 ),
		array( 'jetpack_offline_mode', '__return_true', PHP_INT_MAX, 1 ),
		array( 'jetpack_options', 'hp_env_hide_jetpack_tokens', PHP_INT_MAX, 2 ),
	);
}

/**
 * Lets wp_safe_remote_*() reach the names this site is served on.
 *
 * Those names resolve to a loopback or private address, which WordPress refuses
 * for a host other than the site's own home. The list comes from the
 * environment rather than this file, and holds only this site's host and
 * aliases, so every other private address stays refused.
 *
 * @param bool   $external Whether another filter already allowed the host.
 * @param string $host     Host of the requested URL.
 * @return bool
 */
function hp_env_host_is_external( $external, $host ) {
	if ( $external ) {
		return true;
	}

	$hosts = array_filter( explode( ',', (string) getenv( 'HP_ENV_HOSTS' ) ) );

	return in_array( strtolower( $host ), $hosts, true );
}

/**
 * Keeps a login for a year rather than core's two or fourteen days.
 *
 * @return int Seconds.
 */
function hp_env_auth_cookie_expiration() {
	return YEAR_IN_SECONDS;
}

/**
 * Hides Jetpack's connection tokens from the site, leaving the stored ones as
 * they are.
 *
 * A copy of production's database carries production's tokens. Offline mode
 * stops sync and the identity-crisis check, but Protect and some admin screens
 * still sign requests to WordPress.com with them. Without a token Jetpack sees
 * no connection, and has nothing to sign with.
 *
 * @param mixed  $value Option value.
 * @param string $name  Jetpack option name, without its `jetpack_` prefix.
 * @return mixed
 */
function hp_env_hide_jetpack_tokens( $value, $name ) {
	if ( in_array( $name, array( 'blog_token', 'user_token', 'user_tokens' ), true ) ) {
		return false;
	}

	return $value;
}

<?php
/**
 * Environment prepend for sites that bring their own core
 *
 * Runs before every PHP script.
 * A site on the image's core gets all of this from the image's wp-config.php
 * and the mu-plugins mounted into wp-content. A checked-in core has its own
 * wp-config.php, and nothing can be mounted into its wp-content without Docker
 * writing a mountpoint into the repo — so @happyprime/env mounts this file and
 * a php.ini naming it as auto_prepend_file instead. Nothing here needs
 * WordPress to have loaded; it hasn't.
 */

// TLS ends at the proxy, so PHP sees plain HTTP. Without this WordPress treats
// every https request as insecure and redirects to itself forever.
if ( isset( $_SERVER['HTTP_X_FORWARDED_PROTO'] ) && 'https' === $_SERVER['HTTP_X_FORWARDED_PROTO'] ) {
	$_SERVER['HTTPS'] = 'on';
}

// The `config` block of .happy-env.json, as guarded defines. Bare PHP, no
// opening tag, exactly as the image's wp-config.php would eval it.
$hp_env_config = getenv( 'WORDPRESS_CONFIG_EXTRA' );
if ( $hp_env_config ) {
	eval( $hp_env_config );
}
unset( $hp_env_config );

// The mail catcher, shared with the mu-plugin that sites on the image's core
// load. See services/mailpit/mail.php.
require_once '/usr/local/etc/php/hp-env-mail.php';

/**
 * Defines core's wp_mail() on the first filter wp-settings.php applies.
 *
 * That is just after plugin.php loads and before any mu-plugin or plugin does,
 * so no plugin's wp_mail() gets in first. Debug mode is left as it was.
 *
 * @param bool $enabled Passed through untouched.
 * @return bool
 */
function hp_env_define_core_wp_mail_early( $enabled ) {
	hp_env_define_core_wp_mail();

	return $enabled;
}

// add_action() doesn't exist yet. wp-includes/plugin.php feeds whatever is
// already in $wp_filter through WP_Hook::build_preinitialized_hooks(), so a
// hook in this shape fires like any other.
$GLOBALS['wp_filter']['enable_wp_debug_mode_checks'][ PHP_INT_MIN ]['hp_env_define_core_wp_mail_early'] = array(
	'function'      => 'hp_env_define_core_wp_mail_early',
	'accepted_args' => 1,
);
$GLOBALS['wp_filter']['phpmailer_init'][ PHP_INT_MAX ]['hp_env_mailpit'] = array(
	'function'      => 'hp_env_mailpit',
	'accepted_args' => 1,
);

// The local site defaults, shared with the mu-plugin that sites on the image's
// core load, seeded the same way. See services/wordpress/local.php.
require_once '/usr/local/etc/php/hp-env-local.php';

foreach ( hp_env_local_filters() as list( $hp_env_hook, $hp_env_callback, $hp_env_priority, $hp_env_args ) ) {
	$GLOBALS['wp_filter'][ $hp_env_hook ][ $hp_env_priority ][ $hp_env_callback ] = array(
		'function'      => $hp_env_callback,
		'accepted_args' => $hp_env_args,
	);
}
unset( $hp_env_hook, $hp_env_callback, $hp_env_priority, $hp_env_args );

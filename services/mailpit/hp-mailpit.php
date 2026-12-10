<?php
/**
 * Plugin Name: Mail catcher
 * Description: Sends every message this site produces to the shared Mailpit container rather than out to the internet.
 *
 * Mounted into every site by @happyprime/env. This can't live in wp-config the
 * way the rest of the environment's configuration does, because the filter it
 * needs is added before WordPress has any filters to add it to.
 */

/**
 * Points PHPMailer at Mailpit's SMTP listener.
 *
 * Hooked last so that a site which configures its own SMTP transport still has
 * its mail caught here rather than delivered from a development machine.
 *
 * @param PHPMailer\PHPMailer\PHPMailer $phpmailer Mailer about to send.
 */
add_action(
	'phpmailer_init',
	function ( $phpmailer ) {
		$phpmailer->isSMTP();
		$phpmailer->Host     = 'hp-mailpit';
		$phpmailer->Port     = 1025;
		$phpmailer->SMTPAuth = false;

		// Opportunistic TLS has nothing to protect on a container network, and
		// Mailpit's certificate is not one this container would trust anyway.
		$phpmailer->SMTPAutoTLS = false;
		$phpmailer->SMTPSecure  = '';
	},
	PHP_INT_MAX
);

/**
 * Reads Postmark's settings as disabled, so it never replaces wp_mail().
 *
 * Postmark defines its own wp_mail(), which posts to Postmark's API and never
 * reaches PHPMailer, whenever its stored settings are enabled, as they are in a
 * copy of a production database. Read as disabled, core's wp_mail() stays and
 * the message reaches Mailpit like any other. The stored value is untouched.
 *
 * @param mixed $settings The `postmark_settings` option, a JSON string.
 * @return mixed The same settings with `enabled` off.
 */
add_filter(
	'option_postmark_settings',
	function ( $settings ) {
		$decoded = is_string( $settings ) ? json_decode( $settings, true ) : null;

		if ( ! is_array( $decoded ) ) {
			return $settings;
		}

		$decoded['enabled'] = 0;

		// Postmark decodes the option itself, so it has to stay a string.
		return wp_json_encode( $decoded );
	},
	PHP_INT_MAX
);

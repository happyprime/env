<?php
/**
 * Mail catcher
 *
 * Keeps every message a site sends on core's path through PHPMailer, then
 * points PHPMailer at the shared Mailpit container.
 *
 * Mounted into every site by @happyprime/env, outside wp-content so that a site
 * bringing its own core can load it too. The mu-plugin in this directory loads
 * it on sites running the image's core, and services/php/prepend.php on the
 * others. Each hooks these functions in its own way. Including this file needs
 * nothing from WordPress.
 */

/**
 * Defines core's own wp_mail() before any plugin can define another.
 *
 * wp_mail() is pluggable: the first definition wins, and core's comes last,
 * after every plugin has loaded. A mail plugin that sends through its
 * provider's API often defines its own, which never reaches PHPMailer. Each
 * checks function_exists() first, so defining core's before they load keeps
 * all of them on core's path. The code is read from the running core, so it
 * always matches its version.
 */
function hp_env_define_core_wp_mail() {
	if ( function_exists( 'wp_mail' ) ) {
		return;
	}

	// The guarded block exactly as pluggable.php declares it. Older cores
	// write `!function_exists`, without the space.
	$pattern = "/^if\s*\(\s*!\s*function_exists\(\s*'wp_mail'\s*\)\s*\)\s*:\s*$.*?^endif;/ms";
	$source  = file_get_contents( ABSPATH . WPINC . '/pluggable.php' );

	if ( preg_match( $pattern, $source, $block ) ) {
		eval( $block[0] );
	} else {
		error_log( '@happyprime/env: wp_mail() not found in pluggable.php, so a mail plugin may send real mail.' );
	}
}

/**
 * Points PHPMailer at Mailpit's SMTP listener.
 *
 * Hooked last so that a site which configures its own SMTP transport still has
 * its mail caught rather than delivered from a development machine.
 *
 * Some mail plugins leave wp_mail() alone and put a PHPMailer subclass of their
 * own in the global instead, whose send() posts to their provider's API. That
 * object is replaced here with the class core would have built, carrying the
 * same message.
 *
 * @param PHPMailer\PHPMailer\PHPMailer $phpmailer Mailer about to send, by reference.
 */
function hp_env_mailpit( &$phpmailer ) {
	$base = 'PHPMailer\PHPMailer\PHPMailer';

	// Cores before 5.5 ship an older PHPMailer, which needs none of this.
	if ( $phpmailer instanceof $base ) {
		$core = $base;

		// Newer cores build a subclass of their own.
		if ( file_exists( ABSPATH . WPINC . '/class-wp-phpmailer.php' ) ) {
			require_once ABSPATH . WPINC . '/class-wp-phpmailer.php';
			$core = 'WP_PHPMailer';
		}

		if ( ! in_array( get_class( $phpmailer ), array( $base, $core ), true ) ) {
			$replacement = new $core( true );

			foreach ( ( new ReflectionClass( $base ) )->getProperties() as $property ) {
				if ( $property->isStatic() ) {
					continue;
				}
				if ( PHP_VERSION_ID < 80100 ) {
					$property->setAccessible( true );
				}
				$property->setValue( $replacement, $property->getValue( $phpmailer ) );
			}

			$phpmailer = $replacement;
		}

		// isSMTP() needs PHPMailer's SMTP class, which core loads only when it
		// builds the mailer itself.
		require_once ABSPATH . WPINC . '/PHPMailer/SMTP.php';
	}

	$phpmailer->isSMTP();
	$phpmailer->Host     = 'hp-mailpit';
	$phpmailer->Port     = 1025;
	$phpmailer->SMTPAuth = false;

	// Opportunistic TLS has nothing to protect on a container network, and
	// Mailpit's certificate is not one this container would trust anyway.
	$phpmailer->SMTPAutoTLS = false;
	$phpmailer->SMTPSecure  = '';
}

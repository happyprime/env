<?php
/**
 * Plugin Name: Mail catcher
 * Description: Sends every message this site produces to the shared Mailpit container rather than out to the internet.
 *
 * Mounted into every site that runs the image's core by @happyprime/env. This
 * can't live in wp-config the way the rest of the environment's configuration
 * does, because the filter it needs is added before WordPress has any filters
 * to add it to. The catcher itself is in mail.php, beside this file.
 */

require_once '/usr/local/etc/php/hp-env-mail.php';

// Must-use plugins load before every other plugin, so this is in time.
hp_env_define_core_wp_mail();

add_action( 'phpmailer_init', 'hp_env_mailpit', PHP_INT_MAX );

<?php
/**
 * Plugin Name: Local site defaults
 * Description: Keeps a local copy of production from acting as production, and makes the site easier to work on.
 *
 * Mounted into every site that runs the image's core by @happyprime/env. The
 * filters themselves are in local.php, beside this file.
 */

require_once '/usr/local/etc/php/hp-env-local.php';

foreach ( hp_env_local_filters() as $hp_env_filter ) {
	add_filter( ...$hp_env_filter );
}
unset( $hp_env_filter );

"""Bot Federation dashboard backend package.

This file makes ``dashboard`` a regular subpackage so both entry paths can
import :mod:`dashboard.federation_service`:

* Hermes loads the plugin as ``hermes_plugins.<slug>`` and ``tools.py`` uses a
  relative import into this package.
* Tests and the dashboard API importer put the plugin root on ``sys.path`` and
  import ``dashboard.federation_service`` directly.

Keeping this module import-light matters: ``tools.py`` is imported during
plugin discovery, and nothing here should require FastAPI or the ``bfed`` CLI.
"""

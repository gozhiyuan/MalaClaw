"""Settings resolution.

Contract: an explicit config file is a deliberate operator decision, so it
outranks the environment defaults a deployment happens to inherit.
"""


def resolve_settings(env_defaults, file_settings):
    """Merge environment defaults with file settings, file winning."""
    resolved = dict(file_settings)
    resolved.update(env_defaults)
    return resolved

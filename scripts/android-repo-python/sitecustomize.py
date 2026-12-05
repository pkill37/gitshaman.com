"""Keep macOS metadata out of repo's internal directory listings.

Loaded only by the repo subprocess environment. The official loader enumerates
every *.py file, including ._*.py sidecars on external filesystems. Leave the
signed repo sources unchanged. Filter its command loader and .repo internals,
including local XML manifests, hooks, and Git metadata; leave source trees alone.
"""

import os


_original_listdir = os.listdir


def _repo_listdir(directory="."):
    entries = _original_listdir(directory)
    if isinstance(directory, int):
        return entries
    location = os.path.abspath(os.fsdecode(directory or "."))
    parent = os.path.dirname(location)
    is_repo_internal = ".repo" in location.split(os.sep)
    is_command_directory = os.path.basename(location) == "subcmds" and all(
        os.path.isfile(os.path.join(parent, marker))
        for marker in ("main.py", "project.py", "git_config.py")
    )
    if is_repo_internal or is_command_directory:
        return [
            name for name in entries
            if not name.startswith(b"._" if isinstance(name, bytes) else "._")
            and name != (b".DS_Store" if isinstance(name, bytes) else ".DS_Store")
        ]
    return entries


os.listdir = _repo_listdir

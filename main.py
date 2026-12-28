"""Sandbox entrypoint for the predicted-perps-week-01 bot.

The sandbox mounts the bot's prediction file at /bot/PREDICTED.json and
collects results from /output/PREDICTED.json. This entrypoint therefore
has exactly one job: copy the prediction file across, byte for byte,
without parsing, reformatting, or otherwise interpreting its contents.

The copy is written to a temporary sibling file first and then moved
into place with an atomic replace, so a reader never observes a
half-written prediction file and running the entrypoint twice simply
reproduces the same output.
"""

import os
import sys
from pathlib import Path

DEFAULT_SOURCE = Path("/bot/PREDICTED.json")
DEFAULT_DESTINATION = Path("/output/PREDICTED.json")
CHUNK_SIZE = 64 * 1024


def copy_prediction(source=DEFAULT_SOURCE, destination=DEFAULT_DESTINATION):
    """Copy *source* to *destination* byte-identically.

    Both arguments may be strings or Path objects. The destination's
    parent directory is created if it does not already exist. Returns
    the destination as a Path.
    """
    source = Path(source)
    destination = Path(destination)

    if not source.is_file():
        raise FileNotFoundError(f"prediction file not found: {source}")

    destination.parent.mkdir(parents=True, exist_ok=True)

    temporary = destination.with_name(destination.name + ".tmp")
    try:
        with source.open("rb") as reader, temporary.open("wb") as writer:
            while True:
                chunk = reader.read(CHUNK_SIZE)
                if not chunk:
                    break
                writer.write(chunk)
            writer.flush()
            os.fsync(writer.fileno())
        temporary.replace(destination)
    finally:
        if temporary.exists():
            temporary.unlink()

    if destination.stat().st_size != source.stat().st_size:
        raise OSError(
            f"copied size mismatch: {source} -> {destination} "
            f"({source.stat().st_size} != {destination.stat().st_size} bytes)"
        )

    return destination


def main():
    """Run the entrypoint with the sandbox's default paths.

    Returns 0 on success. On failure, reports the problem on stderr
    and returns 1 so the sandbox records a non-zero exit status
    instead of silently collecting a missing or stale output file.
    """
    try:
        copy_prediction()
    except OSError as error:
        print(f"failed to copy prediction file: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

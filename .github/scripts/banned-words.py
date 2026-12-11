#!/usr/bin/env python3
"""Fail when a pull request contains a word from the banned word list.

The list is kept out of the repository: it comes from the BANNED_WORDS secret, one Python regular expression per line
(blank lines and lines starting with # are skipped), matched case-insensitively. The report names only where a match
is, never the matched text or the pattern, so the log does not give the list away.

Checked: the pull request title and description, every commit message, the paths of changed files and every added
line of the diff.

Dependabot and forked pull requests cannot read secrets; without a list the check is skipped with a warning.
"""

import os
import re
import subprocess
import sys


def git(*args: str) -> str:
    # quotePath off: paths with non-ASCII characters come out as they are, not as octal escapes.
    return subprocess.run(['git', '-c', 'core.quotePath=false', *args], check=True, capture_output=True).stdout.decode('utf-8', 'replace')


def main() -> int:
    lines = (line.strip() for line in os.environ.get('BANNED_WORDS', '').splitlines())
    patterns = [re.compile(line, re.IGNORECASE) for line in lines if line and not line.startswith('#')]
    if not patterns:
        print('::warning::No banned word list (the BANNED_WORDS secret is not readable here); skipping the check.')
        return 0

    def banned(text: str) -> bool:
        return any(p.search(text) for p in patterns)

    found: list[str] = []

    for name, label in (('PR_TITLE', 'the pull request title'), ('PR_BODY', 'the pull request description')):
        for n, line in enumerate(os.environ.get(name, '').splitlines(), 1):
            if banned(line):
                found.append(f'::error::Line {n} of {label} contains a banned word.')

    base, head = os.environ['BASE'], os.environ['HEAD']
    for sha in git('rev-list', '--no-merges', f'{base}..{head}').split():
        for n, line in enumerate(git('log', '-1', '--format=%B', sha).splitlines(), 1):
            if banned(line):
                found.append(f'::error::Line {n} of the message of commit {sha[:7]} contains a banned word.')

    path = None
    new_line = 0
    hunk = re.compile(r'^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@')
    for line in git('diff', '--no-color', '--no-ext-diff', '-U0', f'{base}...{head}').splitlines():
        if line.startswith('+++ '):
            path = None if line == '+++ /dev/null' else line[len('+++ b/'):]
            if path is not None and banned(path):
                found.append(f'::error file={path}::The path of {path} contains a banned word.')
        elif line.startswith('@@'):
            match = hunk.match(line)
            new_line = int(match.group(1)) if match else 0
        elif line.startswith('+') and path is not None:
            if banned(line[1:]):
                found.append(f'::error file={path},line={new_line}::Line {new_line} of {path} contains a banned word.')
            new_line += 1

    for message in found:
        print(message)
    if found:
        print('Remove the banned words above and push again (edit the title or description on GitHub if the match is '
              'there; reword commit messages with git rebase and git push --force-with-lease).')
        return 1
    print('No banned words.')
    return 0


if __name__ == '__main__':
    sys.exit(main())

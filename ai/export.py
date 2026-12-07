"""Export a Claude Code session transcript (.jsonl) to Markdown for ai/.

Follows the path that led to the last message, so turns that were rewound
are left out. Keeps what the person typed and what Claude wrote. Each tool
call becomes one line (tool name and its description); tool output is left
out. Home paths and the author's email are redacted.

    python3 ai/export.py ~/.claude/projects/<project>/<session>.jsonl > ai/conversation.md
"""
import json
import re
import sys
from pathlib import Path

HOME = str(Path.home())
EMAIL = re.compile(r'[\w.+-]+@gmail\.com')


def redact(s: str) -> str:
    return EMAIL.sub('<email>', s.replace(HOME, '~'))


def load(path):
    by_id, last = {}, None
    for line in open(path):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if 'uuid' in d:
            by_id[d['uuid']] = d
            if d.get('type') in ('user', 'assistant'):
                last = d
    return by_id, last


def path_to(by_id, last):
    """The chain of entries ending at `last`, oldest first. Crosses compaction
    boundaries through logicalParentUuid."""
    out, cur = [], last
    while cur:
        out.append(cur)
        nxt = cur.get('parentUuid') or cur.get('logicalParentUuid')
        cur = by_id.get(nxt)
    return out[::-1]


def text_of(content):
    if isinstance(content, str):
        return [('text', content)]
    parts = []
    for c in content or []:
        if c.get('type') == 'text':
            parts.append(('text', c['text']))
        elif c.get('type') == 'tool_use':
            i = c.get('input', {})
            what = i.get('description') or i.get('file_path') or i.get('skill') or i.get('action') or ''
            parts.append(('tool', f"{c['name']}: {what}".rstrip(': ')))
    return parts


def skip_user(text: str) -> bool:
    # Harness messages: task notifications, reminders, command echoes.
    return text.lstrip().startswith('<') or text.startswith('This session is being continued')


def main(path):
    by_id, last = load(path)
    day = None
    print('# Conversation\n')
    print('Exported from the Claude Code transcript by `ai/export.py`. Tool output, '
          'harness messages and rewound turns are left out; each tool call is one line.\n')
    for e in path_to(by_id, last):
        if e.get('isCompactSummary') or e.get('isMeta'):
            continue
        role = e.get('type')
        if role not in ('user', 'assistant'):
            if e.get('subtype') == 'compact_boundary':
                print('\n---\n*Context compacted here.*\n')
            continue
        d = e.get('timestamp', '')[:10]
        if d != day:
            day = d
            print(f'\n## {d}\n')
        for kind, t in text_of(e['message'].get('content')):
            t = redact(t.strip())
            if not t:
                continue
            if role == 'user' and kind == 'text':
                if skip_user(t):
                    continue
                stamp = e['timestamp'][11:16]
                print(f'\n### Stuart ({stamp} UTC)\n\n' + '\n'.join('> ' + l for l in t.split('\n')) + '\n')
            elif role == 'assistant' and kind == 'text':
                print('\n**Claude:**\n\n' + t + '\n')
            elif kind == 'tool':
                print(f'- `{t}`')


if __name__ == '__main__':
    main(sys.argv[1])

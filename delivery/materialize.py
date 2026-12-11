"""Prepare the common executable files in a staging directory for a delivery role."""
import argparse
from pathlib import Path
import shutil

HERE = Path(__file__).resolve().parent
RUNTIME = HERE.parent
OPS_ONLY = {'Jenkins本轮证据.mjs', 'Jenkins登记范围.mjs'}


def materialize(role, destination):
    executor = destination / '_执行器'
    executor.mkdir(parents=True, exist_ok=True)
    sources = HERE / 'src'
    for source in sorted(sources.iterdir()):
        if source.name == 'verify-runtime.inc' or (role == 'project' and source.name in OPS_ONLY):
            continue
        shutil.copy2(source, executor / source.name)
    generated = {
        '执行锁.mjs': 'delivery-execution-lock.js',
        '增量升级.mjs': 'incremental-update.js',
        'Gate快照.mjs': 'gate-runtime-fingerprint.js',
    }
    if role != 'project':
        generated['Jenkins登记范围.mjs'] = 'jenkins-registry-scope.js'
    for filename, module in generated.items():
        contents = (RUNTIME / 'lib' / module).read_text(encoding='utf8')
        if filename == '增量升级.mjs':
            for original, replacement in (('./gate-runtime-fingerprint.js', './Gate快照.mjs'),
                                          ('./delivery-execution-lock.js', './执行锁.mjs')):
                if contents.count(original) != 1:
                    raise ValueError('Unexpected runtime dependency: ' + original)
                contents = contents.replace(original, replacement)
        if filename == 'Gate快照.mjs':
            contents += (sources / 'verify-runtime.inc').read_text(encoding='utf8')
        (executor / filename).write_text(contents, encoding='utf8')
    for relative in ('assets/java-reference.lock.json', 'scripts/java-distribution.py'):
        target = destination / '核验工具' / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(RUNTIME / relative, target)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--role', required=True, choices=['full','ops','project'])
    parser.add_argument('--output', required=True, type=Path, help='new or empty staging directory')
    args = parser.parse_args()
    if args.output.exists() and any(args.output.iterdir()):
        parser.error('Use an empty staging directory.')
    materialize(args.role, args.output)

"""Run offline tests against the materialized full-role executors."""
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from materialize import materialize

if __name__ == '__main__':
    with TemporaryDirectory(prefix='gate-delivery-test-') as folder:
        target = Path(folder)
        materialize('full', target)
        shutil.copytree(Path(__file__).parent / 'tests', target / 'tests')
        tests = sorted((target / 'tests').glob('*.test.mjs'))
        subprocess.run(['node', '--test', *tests], cwd=target, check=True)

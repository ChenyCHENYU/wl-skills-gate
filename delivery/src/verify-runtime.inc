
export function verifyFixedRuntime(home, expected, version) {
  if (!/^[a-f0-9]{64}$/.test(expected || '') || fixedRuntimeFingerprint(home) !== expected) {
    throw Error('Gate运行时字节与本包固定快照不同，未加载该运行时。');
  }
  if (version !== undefined) {
    const pkg = JSON.parse(readFileSync(path.join(home, 'package.json'), 'utf8'));
    if (pkg.name !== '@agile-team/wl-skills-gate' || pkg.version !== version) throw Error('Gate版本与本包不一致。');
  }
}

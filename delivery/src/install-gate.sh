#!/bin/sh
set -eu
if ! command -v npm >/dev/null 2>&1; then printf '%s\n' '[未完成] 当前Node环境没有npm；在同一Node安装中准备npm后重跑，勿修改受控脚本。' >&2; exit 2; fi
WL_INSTALL_BUNDLE=${1:?Gate验收包路径}
WL_INSTALL_PREFIX=${2:?Gate安装根目录}
WL_EXPECTED_RUNTIME=${3:?Gate运行时摘要}
WL_EXPECTED_ARCHIVE=${4:?Gate安装包摘要}
WL_VERIFY_MODULE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/Gate快照.mjs
: "${WL_GATE_NPM_REGISTRY:?请从编号接入脚本选择安装源，不单独执行内部安装器}"
set -- --registry "$WL_GATE_NPM_REGISTRY" --replace-registry-host=registry.npmjs.org
for wl_scope in ${WL_GATE_NPM_SCOPES:-}; do set -- "$@" "--$wl_scope:registry=$WL_GATE_NPM_REGISTRY"; done
WL_INSTALL_FINGERPRINT=$(node --input-type=module - "$WL_INSTALL_BUNDLE" "$WL_INSTALL_PREFIX" "$WL_EXPECTED_ARCHIVE" <<'JS'
import{readFileSync,lstatSync,existsSync}from'node:fs';import path from'node:path';import{createHash}from'node:crypto';
const dest=process.argv[3];if(!path.isAbsolute(dest))throw Error('安装路径须为绝对路径');let current=path.parse(dest).root;for(const part of dest.slice(current.length).split(path.sep)){current=path.join(current,part);try{if(lstatSync(current).isSymbolicLink())throw Error('安装路径不能含符号链接');}catch(e){if(e.code!=='ENOENT')throw e;}}
const [major,minor]=process.versions.node.split('.').map(Number);
if(!(major===22&&minor>=13||major>=24))throw Error('需要Node 22.13+（22系列）或24+');
const value=createHash('sha256').update(readFileSync(process.argv[2])).digest('hex');
if(!/^[a-f0-9]{64}$/.test(process.argv[4]||'')||value!==process.argv[4])throw Error('验收包摘要不匹配，未安装');
process.stdout.write(value);
JS
)
WL_RELEASE_PARENT="$WL_INSTALL_PREFIX/releases"
WL_RELEASE_PREFIX="$WL_RELEASE_PARENT/$WL_INSTALL_FINGERPRINT"
WL_RELEASE_HOME="$WL_RELEASE_PREFIX/node_modules/@agile-team/wl-skills-gate"
mkdir -p "$WL_RELEASE_PARENT"
WL_INSTALL_STAGING=''
trap 'if [ -n "${WL_INSTALL_STAGING:-}" ]; then rm -rf -- "$WL_INSTALL_STAGING"; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
if [ ! -d "$WL_RELEASE_PREFIX" ]; then
  WL_INSTALL_STAGING=$(mktemp -d "$WL_RELEASE_PARENT/.stage-XXXXXX")
  WL_INSTALL_LOGS="$WL_INSTALL_PREFIX/install-logs"
  mkdir -p "$WL_INSTALL_LOGS"
  chmod 700 "$WL_INSTALL_LOGS"
  printf '[安装] 所选源：%s\n[日志] %s\n' "$WL_GATE_NPM_REGISTRY" "$WL_INSTALL_LOGS"
  npm install --prefix "$WL_INSTALL_STAGING" --ignore-scripts --no-audit --no-fund --progress=false --loglevel=notice --fetch-retries=1 --fetch-timeout=60000 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=5000 --logs-dir "$WL_INSTALL_LOGS" "$@" "$WL_INSTALL_BUNDLE"
  printf '%s\n' '[校验] 依赖安装命令已返回，核验Gate运行时摘要后才启用。'
  WL_VERIFY_HOME="$WL_INSTALL_STAGING/node_modules/@agile-team/wl-skills-gate"
  node --input-type=module - "$WL_VERIFY_HOME" "$WL_EXPECTED_RUNTIME" "$WL_VERIFY_MODULE" <<'JS'
import{pathToFileURL}from'node:url';
const{verifyFixedRuntime}=await import(pathToFileURL(process.argv[4]));
verifyFixedRuntime(process.argv[2],process.argv[3]);
JS
  node --input-type=module - "$WL_INSTALL_STAGING" "$WL_RELEASE_PREFIX" <<'JS'
import{renameSync,rmSync}from'node:fs';
try{renameSync(process.argv[2],process.argv[3]);}catch(e){if(!['EEXIST','ENOTEMPTY'].includes(e.code))throw e;rmSync(process.argv[2],{recursive:true});}
JS
  WL_INSTALL_STAGING=''
fi
node --input-type=module - "$WL_RELEASE_HOME" "$WL_EXPECTED_RUNTIME" "$WL_INSTALL_PREFIX/gate-installation.json" "$WL_VERIFY_MODULE" <<'JS'
import{pathToFileURL}from'node:url';
import{writeFileSync,renameSync}from'node:fs';
import{randomUUID}from'node:crypto';
const{verifyFixedRuntime}=await import(pathToFileURL(process.argv[5]));
verifyFixedRuntime(process.argv[2],process.argv[3]);
if(process.env.WL_GATE_PREPARE_ONLY==='1'){console.log('gate-snapshot-prepared-and-fingerprint-verified; active-pointer-unchanged');process.exit(0);}
const target=process.argv[4],tmp=target+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify({gateHome:process.argv[2],runtimeFingerprint:process.argv[3]},null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(tmp,target);
console.log('gate-installed-and-fingerprint-verified');
JS

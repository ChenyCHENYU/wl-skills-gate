#!/bin/sh
set -eu
wl_bundle_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
if [ -n "${WL_NODE_BIN_DIR:-}" ]; then
  wl_node="$WL_NODE_BIN_DIR/node"
  if [ ! -x "$wl_node" ]; then printf '%s\n' '[未完成] WL_NODE_BIN_DIR目录没有可执行node；填写Node的bin目录，不要修改接入脚本。' >&2; exit 2; fi
elif [ -x /opt/nodejs/22.22.3/bin/node ]; then
  wl_node=/opt/nodejs/22.22.3/bin/node
else
  wl_node=$(command -v node || true)
  if [ -z "$wl_node" ]; then
    for wl_candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
      if [ -x "$wl_candidate" ]; then wl_node=$wl_candidate; break; fi
    done
  fi
fi
if [ -z "$wl_node" ]; then printf '%s\n' '[未完成] 未找到Node；准备Node 22.13+（22系列）或24+，特殊路径设置WL_NODE_BIN_DIR。' >&2; exit 2; fi
WL_NODE_BIN_DIR=$(CDPATH= cd -- "$(dirname -- "$wl_node")" && pwd)
PATH="$WL_NODE_BIN_DIR:${PATH:-/usr/bin:/bin}"
export WL_NODE_BIN_DIR PATH
if ! "$wl_node" -e 'var v=process.versions.node.split(".").map(Number);if(!(v[0]===22&&v[1]>=13||v[0]>=24)){console.error("[未完成] 需要Node 22.13+（22系列）或24+；当前"+process.version+"，路径"+process.execPath);process.exit(2);}' ; then
  printf '%s\n' '[未完成] Node版本或启动失败；使用与当前系统/CPU匹配的批准Node。特殊路径设置WL_NODE_BIN_DIR，不修改脚本。' >&2
  exit 2
fi
if ! "$wl_node" --input-type=module - "$wl_bundle_root" <<'JS'
import fs from 'node:fs';import path from 'node:path';import{createHash}from'node:crypto';
try {
 if(!['linux','darwin'].includes(process.platform))throw Error('本包需要Linux/macOS的POSIX环境。Windows请使用WSL2内的Linux版Node/npm/Git及项目克隆；Git Bash不能替代WSL2。');
 const [major,minor]=process.versions.node.split('.').map(Number);
 if(!(major===22&&minor>=13||major>=24))throw Error('需要Node 22.13+（22系列）或24+；当前'+process.version+'，路径'+process.execPath);
 const root=process.argv[2],manifest=JSON.parse(fs.readFileSync(path.join(root,'交付清单.json'),'utf8'));
 const dir=path.join(root,'_执行器');
 if(!fs.lstatSync(dir).isDirectory())throw Error('执行器路径须为交付包内的目录。');
 const declared=new Map(manifest.files?.filter(e=>/^_执行器\/[^/]+\.mjs$/.test(e.path)).map(e=>[e.path,e.sha256]));
 if(!declared.has('_执行器/run.mjs'))throw Error('交付清单缺少主执行器。');
 for(const entry of fs.readdirSync(dir))if(entry.endsWith('.mjs')&&!declared.has('_执行器/'+entry))throw Error('交付清单缺少执行器 '+entry+'。');
 for(const [rel,expected] of declared){
  const file=path.join(root,rel);
  if(!/^[a-f0-9]{64}$/.test(expected||'')||!fs.existsSync(file)||!fs.lstatSync(file).isFile())throw Error('交付执行器缺失或清单无效：'+rel+'。请完整解压同一接入包。');
  if(createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==expected)throw Error('执行器摘要不符：'+rel+'。请从完整接入包恢复。');
 }
}catch(e){console.error('[未完成] '+e.message);process.exitCode=2;}
JS
then
  printf '%s\n' '[未完成] Node启动或执行器检查未通过；按上方原因修复。若为Exec format/库加载错误，准备匹配系统和CPU架构的Node，不要修改接入脚本。' >&2
  exit 2
fi
case " $* " in
  *" --preview "*) ;;
  *" --json "*) ;;
  *)
    printf '[Node] %s\n' "$wl_node"
    ;;
esac
exec "$wl_node" "$wl_bundle_root/_执行器/run.mjs" "$@"

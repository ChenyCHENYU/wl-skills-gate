# 生成交付执行器

工程维护者在 Gate 仓库根目录运行以下命令，生成与当前源码相同版本的执行器及 Java 离线核验工具。

```sh
python3 delivery/materialize.py --role project --output ./staging/project
```

`--role` 可选 `full`、`ops` 或 `project`。输出目录须为空。按既有交付流程加入对应角色入口、步骤映射、批准的工具包和摘要清单，再从实际 ZIP 验证。

现场参数、人员映射与业务项目登记由交付环境提供。运维复验按本轮构建核对证据，群内实际提醒及普通账号访问需要现场验收。

从源码目录运行 `python3 -B delivery/test.py`，验证构建证据、历史登记和 Java 附件识别。实际交付包另从 ZIP 解压复验。

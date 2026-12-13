/**
 * dsh-session-restart — host 包入口（stable entry）。
 *
 * 实现全在 `./entry-v2.js`。这层再导出沿用本 profile 里的版本化入口约定
 * （与 `dsh-archived-sessions`、`dsh-ofm-compat` 同一套，dsh-archived-sessions
 * 的 index.js 头部有完整说明）：
 *
 *   · loader 按 specifier 解析并 import 插件模块；改过的实现在**已经跑着的 dsh**
 *     里不一定生效，因为同一个 URL 可能已被模块缓存命中。要让改动落地，patch 行
 *     必须指向一个**新路径**；
 *   · 于是把「随版本改动的实现」与「包入口」拆开：
 *       - `entry-v2.js` 当前实现（下次再改 → `entry-v3.js`，并把 patch 行的 name 指过去）
 *       - `index.js`    包入口（package.json 的 main/exports 指这里，任何按包路径
 *                       装载的用法都仍然可用，不会因为改名而失效）
 *
 * v2 修的是「已归档会话仍然出现在重启面板里」：归档是显示层过滤，核心列表服务的行
 * 里没有 archived 字段，所以 v1 只能看见「运行中 / 子代理 / 时间窗口」这些行内线索。
 * 详见 entry-v2.js 里 readArchivedIds / underArchivedLineage 的注释。
 *
 * @module dsh-session-restart
 */

export * from './entry-v2.js';

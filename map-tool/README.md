# 档案馆旧地图量测与借阅摘录台

本地运行的旧地图量测、图层对准、地块圈选与借阅摘录服务。零运行时第三方依赖
（验收脚本仅用 `puppeteer-core` 驱动本机 Chrome，不向浏览器下发任何库）。

## 演示数据（确定性生成）

- 两张合成地图（1936 旧档 / 1952 新测），各自带**独立馆内校准点**（6 个地标）
  与独立勘测仿射形变；每图分 `overview` 与 `hi` 两级栅格
- **300 条**地界线段（31 条共享边细分得到，相邻地块严格共边）
- **12 块**相邻地块（4×3 网格，顶点共享扰动）
- 两个合法摘录脚印分跨 P6/P7 界线两侧，各属本地块

重新生成：`npm run generate`（纯 Node + zlib 写 PNG，无外部图像库）。

## 运行

```bash
npm start            # http://127.0.0.1:8088
MAP_STATE_FILE=/tmp/s.json npm start   # 独立状态文件
```

## 关键设计

### 河界不随屏幕缩放漂走
- 所有地块、界线、标记只存**馆藏世界坐标**；视图是单一仿射
  `world -> CSS 像素`，平移/缩放/改窗只改该仿射，标记永不重投影到邻地
- 画布按 `devicePixelRatio` 设 backing store，绘制统一在 CSS 像素坐标系
  （`setTransform(dpr,…)`），1× 与 2× 像素密度走同一条数学链路
- 每个年代的图像先由**本年代自己的校准点**最小二乘拟合
  `image -> world`，再经视图仿射到屏；两年代同一地标的落点可直接比对
- 窄窗→宽窗以视口中心世界点为锚重排，不重置视图

### 高精图层按需读入
- 冷启动只拉所选年代的 `overview`；点「进入量测」才拉 `hi`
- 只选旧年代时，新版任何层级都不产生请求
- 栅格带 ETag + 长缓存；暖返回命中 304/磁盘缓存，额外传输 0 字节

### 草稿不跟入摘录
- 馆员改标先产生**独立草稿版本**（`draft`），确认前不能入单：
  UI 禁选、服务端对伪造请求返回 409
- 摘录在开单时冻结地块版本与多边形快照；之后确认新标线，
  旧摘录仍可重开并对应当时版本
- 开单与每次重开都记录当时的图像读入成本（`Resource Timing` 的
  `transferSize/encodedBodySize`）

### 确认层不挤动按钮
- 确认标线层只在 canvas 内叠加绘制，工具栏按钮无回流；
  验收量测两按钮在切换前后的 `getBoundingClientRect` 位移（预算 8 样式像素）

## 验收（干净 Chrome + CDP）

```bash
# 需要本机 Chrome/headless-shell；可用 CHROME_BIN 指定
CHROME_BIN=/path/to/chrome-headless-shell npm test
```

`test/acceptance.js` 每次用全新 `--user-data-dir` 干净配置启动，在**同一个能
圈选开单的版本**上测量，再于同版本验改标与查旧单：

| 指标 | 预算 | 实测（本机 aarch64，headless Chrome 153） |
| --- | --- | --- |
| 冷导航到应用就绪 | ≤ 3000 ms | 3 次禁缓存硬重载中位数 224–411 ms |
| 前端脚本正文总量 | ≤ 147456 字节 | 23242 字节（app.js + calib.js） |
| 首次可量测耗时 | 记录 | 21–81 ms（高精图按需读入） |
| 1×/2× 校准点图上偏差 | ≤ 2 CSS 像素 | 0.000 CSS 像素（纯仿射标定零残差） |
| 平移缩放后标记偏差 | ≤ 2 CSS 像素 | 1×: 0.35 / 2×: 0.17 CSS 像素（canvas 实测像素） |
| 窄→宽窗后偏差 | ≤ 2 CSS 像素 | 1×: 0.31 / 2×: 0.21 CSS 像素 |
| 确认层切换按钮位移 | ≤ 8 样式像素 | 0.00 px |
| 暖返回额外图像字节 | 304/缓存 | 0 传输字节（Resource Timing transferSize=0） |
| 十轮往返堆留存增量 | ≤ 16 MiB | −0.05 MiB（堆快照可达性分析） |

冷导航取同一次干净配置内 3 次禁缓存硬重载的中位数，并列出全部样本，
以隔离超卖宿主机上的调度停顿；预算仍是每次 3 s。

容器内 arm64 无 root 环境可参考 `scripts/fetch-libs.js` 下载解压运行库，
再以 `LD_LIBRARY_PATH` 指向解压目录运行原生 headless-shell。

## 目录

```
src/generate-data.js  确定性数据集与栅格生成
src/png.js            依赖无关 PNG 编码器
src/calib.js          仿射拟合/求逆/复合（前后端共用，public 下放一份）
src/server.js         零依赖 HTTP 服务、摘录状态机、图像计量
public/               原生 JS 前端（app.js + calib.js + 样式/页面）
test/acceptance.js    CDP 验收套件
```

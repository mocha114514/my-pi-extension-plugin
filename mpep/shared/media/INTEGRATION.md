# MPEP 媒体读取接入指南

`shared/media` 只处理本地媒体：探测轨道、抽取画面、裁剪缩放和截取音频。插件从 `index.ts` 导入 `createMediaReader` 和所需类型，不直接调用内部解码器。**模型配置、工具显隐、附件 ID、厂商协议和响应续接都属于上层适配器。**

## 在插件中调用

以 `mpep/<plugin>/index.ts` 为例。插件先按 Pi 当前的 `ctx.cwd` 解析请求指定的文件，将本地绝对路径和本次调用的 `signal` 传入。共享层不认识 Pi 的工作目录；不要传 URL、网络共享路径、播放列表或目录。

```ts
import { createMediaReader } from "../shared/media/index.ts";
import { getCacheDir } from "../shared/paths.ts";

const reader = createMediaReader(getCacheDir());

async function preview(file: string, signal?: AbortSignal) {
    const info = await reader.probe(file, signal);
    const interval = { startSeconds: 0, endSeconds: Math.min(6, info.durationSeconds) };

    const frames = info.width && info.height
        ? await reader.readFrames(file, { ...interval, count: 4 }, signal)
        : [];
    const audio = info.hasAudio
        ? await reader.readAudio(file, { ...interval, sampleRate: 16000 }, signal)
        : undefined;

    return { info, frames, audio };
}
```

三个方法均为异步调用，最后一个参数是可选的 `AbortSignal`。只需要画面时不要读取音频。`readFrames` 和 `readAudio` 各自会探测源文件，不要求预先调用 `probe`。取消会中止排队或正在执行的读取，以 `AbortError` 拒绝；上层应传播取消，不自动重试。

## 时间、坐标与输出

`probe` 返回 `durationSeconds`、`width`、`height`、`sourceFps`、`hasAudio`。纯音频文件的宽、高和帧率为 0。时间单位是秒，原点为文件播放起点。区间为非空的 `[startSeconds, endSeconds)`，结束时间不超过文件时长。

`readFrames` 每次只选一种采样方式。下表各行均可直接作为第二个参数，示例要求源文件覆盖相应位置。

| 参数 | 语义 |
| --- | --- |
| `{ timestamps: [0.25, 1.5] }` | 指定播放时间，允许小数，不含文件终点。 |
| `{ frameIndices: [0, 23] }` | 从 0 开始的精确帧序号。按原始数组长度校验上限后去重，重复帧号只返回一帧。不要用平均帧率换算，可变帧率视频尤需注意。 |
| `{ startSeconds: 2, endSeconds: 5, fps: 2 }` | 从第 2 秒起每 0.5 秒采样，最后一个采样点为 4.5 秒。 |
| `{ startSeconds: 2, endSeconds: 5, count: 3 }` | 从区间起点等距采样，步长为区间长度除以 `count`；此例取 2、3、4 秒。 |

- **几何顺序**：按显示方向旋转 → `crop` → `size`。`probe` 的宽高已反映显示方向，旋转 90° 或 270° 时宽高互换。`crop: { x: 100, y: 50, width: 640, height: 360 }` 以该全分辨率画面左上角为 `(0, 0)`，矩形不得越界。再传 `size: { width: 320, height: 180 }` 即缩放到指定像素尺寸；不要再次旋转或使用缩略图坐标。
- **画面**：返回按时间升序排列的 `{ timestampSeconds, mimeType, data: Buffer }[]`。多个采样点可能命中同一帧，去重后数量可能少于请求数。标注使用实际源帧的 `timestampSeconds`，不是采样点或相对区间的偏移。按返回的 `mimeType` 处理 JPEG/PNG，勿假定数组顺序对应输入顺序。
- **音频**：返回 `{ startSeconds, mimeType, data: Buffer }`，当前为 `audio/wav`、16 位 PCM、最多双声道。`sampleRate` 省略时沿用源采样率。起点是请求的播放时间，延迟音轨保留前导静音；无音轨或区间没有可用数据时可能报错。

## 依赖与资源边界

`cacheDir` 是 `getCacheDir()` 返回的 MPEP 缓存根目录，不是项目目录或 FFmpeg 所在目录。安装阶段由 `postinstall` 按 `ffmpeg/distribution/release.mjs` 固定的 Shaka 构建准备 `ffmpeg` 和 `ffprobe`，校验大小及 SHA-256，存放在 `<cacheDir>/dependencies/ffmpeg/<版本>/<平台-架构>/`。构造读取器不产生 I/O；读取时只解析并校验缓存中的二进制，不自动下载或回退到系统 `PATH`。缺损时可按提示手动补齐，或在前台 Pi TUI 的启动提示或 `/m-ffmpeg` 命令中明确确认下载；校验成功后当前会话即可重试。

共享层单次最多 128 个采样点，图片合计或单段音频输出最多 64 MiB。裁剪和输出尺寸须为正整数，单边最多 16384 像素，面积最多 `4096 × 4096` 像素。长视频优先少量 `count` 预览，再缩小区间或裁剪；精确帧号可能需要从头解码到最大序号。上层可按模型和上下文预算收紧限制。

## 工具与厂商适配

**通用路径 `video-reader/`**：默认开启，`read_video({ path })` 只返回元数据；增加采样参数后返回 Pi 标准文本与图片块，每张图片前标注实际源时间，不注入音频。区间采样省略起止时默认覆盖全片。工具限制为每次最多 16 帧、单边 2048 像素、图片合计 12 MiB。沿用 Pi 的工具权限和禁用规则，不负责判断厂商能力。

**OpenAI 路径 `responses-openai-hosted-tools/`**：在 Pi 的 `models.json` 中，将以下片段合入对应提供商的 `models[]` 模型项或 `modelOverrides[模型 ID]`。显式覆盖优先，包括 `false`。

```json
{ "openai-hosted-tools": { "video_read": true } }
```

- `config.ts` 与 `request-routing.ts` 按**本次实际物理模型**判断：仅 `openai-responses` 且 `getRules().forModel(physicalModel).video_read === true` 时接管。虚拟模型按每次路由结果判断，不猜模型名、不探测能力。
- `video-tools.ts` 在请求副本上处理初始和增量工具声明。未接管时隐藏 `attach_video`；接管时隐藏 `read_video`，只保留 Pi 原已激活、未被用户或子代理禁用的 `attach_video`。执行时核对发起调用的物理模型，不改全局工具列表或历史，不因原生失败转用通用工具。
- `video-read/` 注册标准 Pi 工具 `attach_video({ path })`，不是斜杠命令。它返回 `video_id`，不直接返回媒体。原生 `video_read` 是单独的客户端执行协议；桥接层只通过已登记的 ID 取本地文件，按需调用共享读取器，并负责厂商格式与续接。桥接不可用时不声明无处理器的原生工具。这里描述模块边界，不代表远端兼容性已经验证。

**未来 Gemini 适配示例（仅架构）**：由独立插件读取自己的显式模型配置，在实际路由确定后决定是否接管。若协议需要本地处理，由该插件把请求转换成 `MediaReader` 参数，再将时间戳和二进制结果转换成厂商要求的格式。附件生命周期、请求限制与错误处理留在该插件；不让 `video-reader` 识别 Gemini，也不把 OpenAI 的字段或续接逻辑移入共享层。

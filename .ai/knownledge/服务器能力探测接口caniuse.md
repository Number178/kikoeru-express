# 服务器能力探测接口 `/api/caniuse`

> 客户端（含 iOS）用它判断服务器是否支持某个功能/接口。辅助接口，与版本号无关。

## 为什么需要它

只靠 `GET /api/version` 的版本号判断「某功能是否可用」不够可靠：接口可能被移植、回退，或用不同分支按需编译；版本号相同不代表能力相同。因此提供显式的能力查询。

## 请求

```
GET /api/caniuse?apiName=waveform
GET /api/caniuse?apiName=waveform&apiName=lufs     # 重复传参
GET /api/caniuse?apiName=waveform,lufs             # 逗号分隔
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `apiName` | 是 | 一个或多个能力名。可重复传参或逗号分隔；大小写不敏感。 |

## 响应

| 状态码 | body |
| --- | --- |
| 200 | `{"results":[{"apiName":"waveform","supported":true},{"apiName":"foo","supported":false}]}` |
| 400 | 一个都没传 / 全为空 / 参数校验失败 |

规则：

- 按**首次出现顺序**去重（大小写不敏感），回显客户端传入的原始写法；
- 不认识的能力返回 `supported:false`（不是错误）；
- 只读查询，无副作用。

## 当前支持的能力

| apiName | 含义 | 关联文档 |
| --- | --- | --- |
| `waveform` | 波形接口（`/api/media/calculate/waveform...`，KWAV v4 + SSE 进度通知） | `.ai/knownledge/waveform接口与KWAV二进制格式.md` |
| `total_duration_order` | 作品列表/搜索支持按 `total_duration`（总时长）排序：`/api/works`、`/api/search` 的 `order=total_duration` | — |
| `loudnorm_version_2` | loudnorm 响度接口支持 `?version=2` 非阻塞模式，以及 `/calculate/loudnorm/stream_notify/:id/:hash`（SSE）进度通知 | — |

新增能力时，把名字加进 `src/routes/caniuse.ts` 的 `SUPPORTED_CAPABILITIES`，并确保对应接口确实可用。

## 客户端用法建议

- 在真正调用某能力对应的接口前探测一次，可一次批量传多个能力名。
- 例如实现波形功能前：`GET /api/caniuse?apiName=waveform`，`results[0].supported === true` 才调用波形接口；为 false 时降级（不显示波形）。
- 调 `/calculate/loudnorm/:id/:hash?version=2`（非阻塞 + SSE 进度）前，先探测 `loudnorm_version_2`；`supported == false` 时改用不带 `version` 的阻塞式调用。

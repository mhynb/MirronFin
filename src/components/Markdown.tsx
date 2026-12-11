/**
 * AI 自然语言输出的 Markdown 渲染（追问回答 / JSON 解析失败时的纯文本降级）。
 *
 * 为什么需要：AI 回答里大量使用 `**加粗**`、`- 列表`、表格等 Markdown 语法。
 * 之前直接把字符串塞进 div，星号和井号会原样显示出来。
 *
 * 技术选型：react-markdown（已经在依赖里，v9）+ remark-gfm（表格/删除线）
 * + remark-breaks（把单个换行渲染成换行）。
 * 后者是关键——AI 回答习惯用单换行分段，标准 Markdown 会把相邻行合并成同一段，
 * 不加插件的话格式会在渲染时悄悄塌掉。
 *
 * 安全性：未安装 rehype-raw，原始 HTML 不会被解析；react-markdown v9 默认
 * urlTransform 会拦掉 javascript: 等危险协议，链接统一新窗口打开并带 noopener。
 */

import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

export default function Markdown({ text }: { text: string }) {
  return (
    <div className="chat-md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

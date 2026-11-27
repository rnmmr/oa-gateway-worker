import type { Component, OaRecord } from "./models.js";

/**
 * 把组件描述渲染成一段"可读的文本 + 交互提示"。
 * 返回 title / text / 提示语，供各平台组装。
 */
export interface RenderedCard {
  title: string;
  text: string;
  hint: string;
}

/** 交互按钮的元素数组（choice→一组按钮，confirm→确认/取消）；text 组件不生成按钮 */
export interface ActionElement {
  tag: string;
  [k: string]: unknown;
}

export function buildActionElements(
  rec: OaRecord,
  resolved: Record<string, unknown> | undefined,
): ActionElement[] {
  const answered = resolved ?? {};
  const out: ActionElement[] = [];
  for (const comp of rec.components) {
    if (comp.type === "choice") {
      // 已答选项禁用（换选项按钮置灰，避免重复触发）
      out.push({
        tag: "action",
        actions: (comp.options ?? []).map((opt) => {
          const isChosen = answered[comp.name] === opt.value;
          return {
            tag: "button",
            text: { tag: "plain_text", content: opt.label },
            ...(isChosen ? { type: "primary" } : {}),
            disabled: isChosen,
            value: { oa_id: rec.oa_id, component: comp.name, value: opt.value },
          };
        }),
      });
    } else if (comp.type === "confirm") {
      const chosen = answered[comp.name];
      out.push({
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: chosen === true ? "已确认" : "确认" },
            type: chosen === true ? "primary" : "primary",
            disabled: chosen !== undefined,
            value: { oa_id: rec.oa_id, component: comp.name, value: "true" },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: chosen === false ? "已取消" : "取消" },
            type: chosen === false ? "danger" : "default",
            disabled: chosen !== undefined,
            value: { oa_id: rec.oa_id, component: comp.name, value: "false" },
          },
        ],
      });
    }
    // text：无按钮（走 Web 回复页）
  }
  return out;
}

export function renderCard(rec: OaRecord): RenderedCard {
  const lines: string[] = [];
  if (rec.description) lines.push(rec.description);
  const hintLines: string[] = [];
  for (const c of rec.components) {
    lines.push(renderComponent(c));
    hintLines.push(renderHint(c));
  }
  return {
    title: rec.title,
    text: lines.join("\n\n"),
    hint: hintLines.filter(Boolean).join("；"),
  };
}

function renderComponent(c: Component): string {
  const label = c.label ?? c.name;
  if (c.type === "choice") {
    const opts = (c.options ?? [])
      .map((o, i) => `${i + 1}. ${o.label} (\`${o.value}\`)`)
      .join("\n");
    return `**${label}**（单选）\n${opts}`;
  }
  if (c.type === "confirm") {
    return `**${label}**（确认：请回复 确认/取消）`;
  }
  return `**${label}**（输入）`;
}

function renderHint(c: Component): string {
  const label = c.label ?? c.name;
  if (c.type === "choice") {
    const values = (c.options ?? []).map((o) => o.value).join("/");
    return `${label}: ${values}`;
  }
  if (c.type === "confirm") return `${label}: 确认/取消`;
  return `${label}: 请输入`;
}

/** 把用户已选的 response 渲染成可读文本（choice 显示 label，confirm 显示状态）。withLabel=false 时只输出值（单组件结果卡用，label 已在问题行） */
export function renderResultText(rec: OaRecord, withLabel = true): string {
  const lines: string[] = [];
  for (const c of rec.components) {
    const v = rec.response?.[c.name];
    if (v === undefined || v === null || v === "") continue;
    const label = c.label ?? c.name;
    const head = withLabel ? `**${label}**：` : "";
    if (c.type === "choice") {
      const opt = (c.options ?? []).find((o) => o.value === v);
      lines.push(`${head}${opt?.label ?? String(v)}`);
    } else if (c.type === "confirm") {
      lines.push(`${head}${v === "false" || v === false ? "已拒绝" : "已确认"}`);
    } else {
      lines.push(`${head}${String(v)}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : "（无内容）";
}

/**
 * 构建"结果态"飞书卡片（无按钮）：已回复 / 已取消 / 已过期。
 * status=RESPONDED 且有 response 时展示用户选择，其余展示状态说明。
 */
export function buildResultCard(rec: OaRecord): Record<string, unknown> {
  const rendered = renderCard(rec);
  let text = rendered.text;
  if (rec.status === "RESPONDED" && rec.response) {
    text += `\n\n✅ **已收到你的选择**\n${renderResultText(rec)}`;
  } else if (rec.status === "CANCELLED") {
    text += "\n\n❌ **此申请已取消**";
  } else if (rec.status === "EXPIRED") {
    text += "\n\n⏰ **此申请已过期**";
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: rendered.title } },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: text } },
      {
        tag: "note",
        elements: [
          { tag: "lark_md", content: rec.status === "RESPONDED" ? "选择已记录，无需再次操作" : "本卡片已关闭" },
        ],
      },
    ],
  };
}

  /**
   * 构建"进行中"卡片（多组件逐个填写，尚未全部完成）：
   * 已答组件按钮置灰/选中，未答组件保留可点按钮，顶部附进度提示。
   */
  export function buildProgressCard(rec: OaRecord): Record<string, unknown> {
    const rendered = renderCard(rec);
    const answered: Record<string, unknown> = rec.response ?? {};
    const pendingCount = rec.components.filter((c) => {
      if (c.required === false) return false;
      const v = answered[c.name];
      return v === undefined || v === null || v === "";
    }).length;
    const progressText =
      pendingCount > 0
        ? `⏳ 已填 ${rec.components.length - pendingCount}/${rec.components.length}，请继续`
        : "⏳ 正在提交…";
    let text = `${rendered.text}\n\n**已填写**\n${renderResultText(rec) || "（暂无）"}`;
    return {
      config: { wide_screen_mode: true },
      header: { title: { tag: "plain_text", content: rendered.title } },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: text } },
        ...buildActionElements(rec, answered),
        { tag: "note", elements: [{ tag: "lark_md", content: progressText }] },
      ],
    };
  }

          /**
           * 构建"单组件已答"结果卡（回调响应/更新用）。
           * 与发送时同构：choice/confirm → V1 结构；text/multi → V2 结构。
           * 已答后无按钮，只展示"✅ 已填写：[值]"。
           */
          export function buildAnsweredCard(rec: OaRecord, index: number): Record<string, unknown> {
            const comp = rec.components[index];
            const desc = rec.description ? `${rec.description}\n` : "";
            // label 只在 body 出现一次，header 用 OA 标题，避免重复
            const answer = renderResultText({ ...rec, components: [comp] }, false) || "（空）";
            const questionText = `${desc}**${comp.label ?? comp.name}**\n✅ ${answer}`;
                      // V1 header 只放 OA 标题（去掉【n/N】）；V2 无 header，标题加粗放正文首行
                      const headerTitle = rec.title;
                      const v2QuestionText = `**${rec.title}**\n${questionText}`;

            if (comp.type === "text" || comp.type === "multi") {
              return {
                schema: "2.0",
                body: {
                            elements: [{ tag: "markdown", content: v2QuestionText }],
                },
              };
            }
            return {
              config: { wide_screen_mode: true },
              header: { title: { tag: "plain_text", content: headerTitle } },
              elements: [
                { tag: "div", text: { tag: "lark_md", content: questionText } },
              ],
            };
          }
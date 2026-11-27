import type { Component } from "./models.js";

export class ValidationError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ValidationError";
  }
}

const MAX_TITLE = 200;
const MAX_DESC = 2000;

export function validateCreateInput(body: unknown): {
  title: string;
  description?: string;
  components: Component[];
} {
  const b = body as Record<string, unknown>;
  if (typeof b !== "object" || b === null) {
    throw new ValidationError("请求体必须是 JSON 对象");
  }
  const title = b.title;
  if (typeof title !== "string" || title.trim() === "") {
    throw new ValidationError("title 必填且为非空字符串");
  }
  if (title.length > MAX_TITLE) {
    throw new ValidationError(`title 不能超过 ${MAX_TITLE} 字符`);
  }
  if (b.description !== undefined && typeof b.description !== "string") {
    throw new ValidationError("description 必须是字符串");
  }
  if (b.components === undefined) {
    throw new ValidationError("components 必填");
  }
  const components = validateComponents(b.components);
  return {
    title: title.trim(),
    description:
      typeof b.description === "string" && b.description.length > MAX_DESC
        ? b.description.slice(0, MAX_DESC)
        : typeof b.description === "string"
          ? b.description
          : undefined,
    components,
  };
}

function validateComponents(raw: unknown): Component[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ValidationError("components 必须是非空数组");
  }
  if (raw.length > 8) {
    throw new ValidationError("components 最多 8 个");
  }
  const out: Component[] = [];
  const names = new Set<string>();
  for (const c of raw) {
    const comp = c as Record<string, unknown>;
    const type = comp.type;
        if (type !== "text" && type !== "choice" && type !== "confirm" && type !== "multi") {
      throw new ValidationError(`不支持的组件类型: ${String(type)}`);
    }
    const name = comp.name;
    if (typeof name !== "string" || name.trim() === "") {
      throw new ValidationError("组件 name 必填");
    }
    if (names.has(name)) {
      throw new ValidationError(`组件 name 重复: ${name}`);
    }
    names.add(name);
    const item: Component = {
      type,
      name: name.trim(),
      label: typeof comp.label === "string" ? comp.label : undefined,
      required: comp.required === undefined ? true : Boolean(comp.required),
    };
    if (type === "choice" || type === "multi") {
      const opts = comp.options;
      if (!Array.isArray(opts) || opts.length === 0) {
            throw new ValidationError(`${type} 组件 ${name} 必须提供 options`);
      }
      if (opts.length > 20) {
            throw new ValidationError(`${type} 组件 ${name} 最多 20 个选项`);
      }
      item.options = opts.map((o) => {
        const opt = o as Record<string, unknown>;
        if (typeof opt.value !== "string" || typeof opt.label !== "string") {
              throw new ValidationError(`${type} 组件 ${name} 的选项必须包含 label 和 value`);
        }
        return { label: opt.label, value: opt.value };
      });
          if (type === "multi" && comp.max !== undefined) {
            if (typeof comp.max !== "number" || !Number.isInteger(comp.max) || comp.max < 1) {
              throw new ValidationError(`multi 组件 ${name} max 必须是正整数`);
            }
            item.max = comp.max;
          }
    }
    if (type === "text") {
      if (comp.placeholder !== undefined && typeof comp.placeholder !== "string") {
        throw new ValidationError(`text 组件 ${name} placeholder 必须是字符串`);
      }
      item.placeholder = typeof comp.placeholder === "string" ? comp.placeholder : undefined;
    }
    out.push(item);
  }
  return out;
}

/** 校验用户提交的响应 */
export function validateResponse(components: Component[], raw: unknown): Record<string, unknown> {
  const b = raw as Record<string, unknown>;
  if (typeof b !== "object" || b === null || Array.isArray(b)) {
    throw new ValidationError("响应必须是 JSON 对象");
  }
  const result: Record<string, unknown> = {};
  for (const comp of components) {
    const v = b[comp.name];
    if (v === undefined || v === null || v === "") {
      if (comp.required !== false) {
        throw new ValidationError(`缺少必填字段: ${comp.name}`);
      }
      continue;
    }
    if (comp.type === "choice") {
      const values = new Set((comp.options ?? []).map((o) => o.value));
      if (!values.has(String(v))) {
        throw new ValidationError(`choice 字段 ${comp.name} 的值不在选项中`);
      }
      result[comp.name] = v;
        } else if (comp.type === "multi") {
          const values = new Set((comp.options ?? []).map((o) => o.value));
          if (!Array.isArray(v)) {
            throw new ValidationError(`multi 字段 ${comp.name} 必须是数组`);
          }
          if (v.length === 0) {
            if (comp.required !== false) {
              throw new ValidationError(`缺少必填字段: ${comp.name}`);
            }
            continue;
          }
          if (comp.max !== undefined && v.length > comp.max) {
            throw new ValidationError(`multi 字段 ${comp.name} 最多选 ${comp.max} 项`);
          }
          for (const item of v) {
            if (!values.has(String(item))) {
              throw new ValidationError(`multi 字段 ${comp.name} 的值不在选项中: ${String(item)}`);
            }
          }
          result[comp.name] = v;
    } else if (comp.type === "confirm") {
      const str = String(v).toLowerCase();
      if (str === "1" || str === "true" || str === "yes") result[comp.name] = true;
      else if (str === "0" || str === "false" || str === "no") result[comp.name] = false;
      else throw new ValidationError(`confirm 字段 ${comp.name} 必须是布尔值`);
    } else {
      result[comp.name] = String(v);
    }
  }
  return result;
}

/**
 * 校验"部分响应"（卡片按钮逐个点击场景）：只校验本次提交的字段，
 * 不强制要求未提交的必填字段；与已有 response 合并返回。
 * 多组件卡片逐步收集，全部必填齐后由调用方转为完整 respond。
 */
export function validatePartialResponse(
  components: Component[],
  existing: Record<string, unknown> | undefined,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...(existing ?? {}) };
  for (const key of Object.keys(raw)) {
    const comp = components.find((c) => c.name === key);
    if (!comp) throw new ValidationError(`未知字段: ${key}`);
    const v = raw[key];
    if (v === undefined || v === null || v === "") continue;
    if (comp.type === "choice") {
      const values = new Set((comp.options ?? []).map((o) => o.value));
      if (!values.has(String(v))) {
        throw new ValidationError(`choice 字段 ${comp.name} 的值不在选项中`);
      }
      merged[comp.name] = v;
        } else if (comp.type === "multi") {
          const values = new Set((comp.options ?? []).map((o) => o.value));
          if (!Array.isArray(v)) {
            throw new ValidationError(`multi 字段 ${comp.name} 必须是数组`);
          }
          if (comp.max !== undefined && v.length > comp.max) {
            throw new ValidationError(`multi 字段 ${comp.name} 最多选 ${comp.max} 项`);
          }
          for (const item of v) {
            if (!values.has(String(item))) {
              throw new ValidationError(`multi 字段 ${comp.name} 的值不在选项中: ${String(item)}`);
            }
          }
          merged[comp.name] = v;
    } else if (comp.type === "confirm") {
      const str = String(v).toLowerCase();
      if (str === "1" || str === "true" || str === "yes") merged[comp.name] = true;
      else if (str === "0" || str === "false" || str === "no") merged[comp.name] = false;
      else throw new ValidationError(`confirm 字段 ${comp.name} 必须是布尔值`);
    } else {
      merged[comp.name] = String(v);
    }
  }
  return merged;
}

/** 判断响应是否已覆盖全部必填字段 */
export function isResponseComplete(components: Component[], response: Record<string, unknown> | undefined): boolean {
  if (!response) return false;
  return components.every((c) => {
    if (c.required === false) return true;
    const v = response[c.name];
    return v !== undefined && v !== null && v !== "";
  });
}

/** 校验 target */
export function validateTarget(raw: unknown): {
  platform: string;
  user_id?: string;
  gateway_user_id?: string;
} {
  const b = raw as Record<string, unknown>;
  if (typeof b !== "object" || b === null) {
    throw new ValidationError("target 必填");
  }
  const platform = b.platform;
  if (typeof platform !== "string" || platform.trim() === "") {
    throw new ValidationError("target.platform 必填");
  }
  if (b.user_id !== undefined && typeof b.user_id !== "string") {
    throw new ValidationError("target.user_id 必须是字符串");
  }
  if (b.gateway_user_id !== undefined && typeof b.gateway_user_id !== "string") {
    throw new ValidationError("target.gateway_user_id 必须是字符串");
  }
  if (!b.user_id && !b.gateway_user_id) {
    throw new ValidationError("target 必须提供 user_id 或 gateway_user_id 之一");
  }
  return {
    platform: platform.trim(),
    user_id: typeof b.user_id === "string" ? b.user_id : undefined,
    gateway_user_id:
      typeof b.gateway_user_id === "string" ? b.gateway_user_id : undefined,
  };
}
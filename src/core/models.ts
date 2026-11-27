/** 交互组件：用户看到的输入单元 */
export type ComponentType = "text" | "choice" | "confirm" | "multi";

export interface Option {
  label: string;
  value: string;
}

export interface Component {
  type: ComponentType;
  /** 结果字段名，响应中以该名称返回 */
  name: string;
  label?: string;
  /** text */
  placeholder?: string;
  /** choice / multi */
  options?: Option[];
  /** multi 最多选几个 */
  max?: number;
  /** 是否必填，缺省 true */
  required?: boolean;
}

/** OA 请求状态机 */
export type OaStatus =
  | "CREATED" // 已创建，尚未发送
  | "SENT" // 已推送到目标平台
  | "RESPONDED" // 用户已响应
  | "EXPIRED" // 已过期
  | "CANCELLED" // 已取消
  | "FAILED"; // 发送/回调处理失败

export const TERMINAL_STATUSES: ReadonlySet<OaStatus> = new Set([
  "RESPONDED",
  "EXPIRED",
  "CANCELLED",
  "FAILED",
]);

export interface OaTarget {
  platform: string;
  /** 平台用户 ID；也可用 gateway_user_id 由 Gateway 解析 */
  user_id?: string;
  gateway_user_id?: string;
}

export interface OaRecord {
  oa_id: string;
  title: string;
  description?: string;
  target: OaTarget;
  components: Component[];
  status: OaStatus;
  /** 平台侧消息 ID（发送成功后有值） */
  platform_msg_id?: string;
  /** 拆卡场景：每张卡的消息 ID，与 components 按序对应（可选） */
  platform_msg_ids?: string[];
  response?: Record<string, unknown>;
  error?: string;
  created_at: string;
  updated_at: string;
  sent_at?: string;
  responded_at?: string;
  expires_at: string;
}

/** 注册用户（跨平台统一映射，gateway_user_id → 各平台 open_id/userid） */
export interface GatewayUser {
  platform: string;
  /** 平台侧用户 ID（飞书 open_id / 企微 userid / 钉钉 userid） */
  platform_user_id: string;
  /** 网关内友好别名：自动登记时 = platform_user_id；通讯录同步时 = employee_no（无则 open_id） */
  gateway_user_id: string;
  display_name?: string;
  avatar_url?: string;
  /** 登记来源：message（发消息自动登记）/ directory（通讯录同步） */
  source?: string;
  created_at: string;
  updated_at: string;
}

/** 非法状态迁移 */
export class StateTransitionError extends Error {
  constructor(from: OaStatus, to: OaStatus) {
    super(`非法状态迁移: ${from} -> ${to}`);
    this.name = "StateTransitionError";
  }
}

const TRANSITIONS: Record<OaStatus, ReadonlySet<OaStatus>> = {
  CREATED: new Set(["SENT", "CANCELLED", "FAILED"]),
  SENT: new Set(["RESPONDED", "EXPIRED", "CANCELLED", "FAILED"]),
  RESPONDED: new Set(),
  EXPIRED: new Set(),
  CANCELLED: new Set(),
  FAILED: new Set(),
};

export function canTransition(from: OaStatus, to: OaStatus): boolean {
  return TRANSITIONS[from].has(to);
}

/** 全新 oa_id 生成（时间戳 + 随机后缀） */
export function generateOaId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `oa_${Date.now().toString(36)}${rand}`;
}
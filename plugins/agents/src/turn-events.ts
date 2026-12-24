/**
 * 实例 → 页面的通知：本对话的轮次或积分刚变化（结算、等待确认、被拒、异步任务完成），页面据此重新读取余额与本轮摘要。
 * SDK 的「回复结束」帧在结算之前发出（停止时更是立即发出），不能作为读取时机；通知发给本对话的所有连接，多个标签页同时更新。
 */
export const TURNS_CHANGED_MESSAGE = JSON.stringify({ type: 'agents:turns-changed' })

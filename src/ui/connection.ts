const $ = (id: string) => document.getElementById(id)!;
const clock = (ms: number) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });

export function renderConnection(state: any) {
  const gateway = state.connection;
  const gatewayState = gateway?.state || (state.connected ? 'connected' : state.reconnecting ? 'resuming' : state.running ? 'connecting' : 'disconnected');
  const gatewayLabel: Record<string, string> = { connected: 'QQ Bot 已连接', connecting: 'QQ Bot 连接中', resuming: 'QQ Bot 正在重新连接', disconnected: 'QQ Bot 离线' };
  $('connectionStatus').textContent = gatewayLabel[gatewayState] || gatewayLabel.disconnected!;
  $('connectionStatus').dataset.connected = String(Boolean(state.connected));
  const phase = state.binding || { phase: 'idle' };
  const phaseLabel: Record<string, string> = { idle: state.config.credentialsConfigured ? `已保存机器人 ${state.config.appId}` : '尚未绑定机器人', starting: '正在获取二维码…', waiting: '请用手机 QQ 扫码连接', expired: '二维码已过期，请刷新扫码', saving: '正在保存凭据…', bound: '已绑定并连接', failed: `绑定失败：${phase.reason}` };
  const details = [phaseLabel[phase.phase] || phase.phase];
  if (Number.isFinite(gateway?.heartbeatMs)) details.push(`心跳 ${gateway.heartbeatMs} ms`);
  if (gateway?.reconnectAttempts) details.push(`重连 ${gateway.reconnectAttempts} 次`);
  if (gateway?.reason) details.push(gateway.reason);
  $('bindingStatus').textContent = details.join(' · ');
  const rows: HTMLElement[] = [];
  const row = (text: string, warning: boolean) => {
    const line = document.createElement('p');
    line.dataset.warning = String(warning);
    line.textContent = text;
    rows.push(line);
  };
  if (gateway?.disconnectedAt) {
    row('QQ 网关于 ' + clock(gateway.disconnectedAt) + ' 断开。' +
      (state.reconnecting ? '正在自动重连。' : '请检查网络和绑定状态后重新启动连接。'), true);
  } else if (gateway?.lastRecovery) {
    const last = gateway.lastRecovery;
    row('QQ 网关已于 ' + clock(last.at) + ' 恢复，中断 ' + (last.durationMs / 1000).toFixed(1) + ' 秒，重连 ' + last.attempts + ' 次。', false);
  }
  for (const incident of state.modelNetwork || []) {
    const prefix = incident.label + ' · ' + incident.code + ' · ';
    row(prefix + (incident.recoveredAt ? clock(incident.recoveredAt) + ' 已恢复'
      : clock(incident.failedAt) + ' 失败（连续 ' + incident.count + ' 次）。' + incident.detail), !incident.recoveredAt);
  }
  $('networkDetails').replaceChildren(...rows);
  $('networkDiagnostics').hidden = !rows.length;
  return phase;
}

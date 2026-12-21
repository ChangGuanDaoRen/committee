#!/usr/bin/env node
// Root 状态检查（POC-07）。
//
// 本阶段**不实现** Root Enrollment 的真实执行。
// 只如实报告：Root 尚未初始化。

console.log('Committee Root Status\n');
console.log('  Root Principal        NOT ENROLLED');
console.log('  Root Credential       NOT ENROLLED');
console.log('  Root Passkey          NOT ENROLLED');
console.log('  Root Charter          NOT ACTIVATED');
console.log('  Central Committee     NOT ESTABLISHED');
console.log('');
console.log('说明：');
console.log('  POC-07 只建立 Passkey 认证的技术基础与 Enrollment Wizard 合同，');
console.log('  **不执行真实 Root 初始化**。这属于系统所有者的决定，必须由你亲自执行。');
console.log('');
console.log('  Root 初始化需要：');
console.log('    1. 确认凭据形态（Passkey / 硬件密钥 / OS 密钥库）');
console.log('    2. 亲自完成 Enrollment（交互式确认）');
console.log('    3. 批准 Root Charter 与根保留事项');
console.log('    4. 批准创始委员会与创始成员');
console.log('');
console.log('  production_locked 模式继续拒绝所有真实组织写操作。');

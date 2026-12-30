import { MachineCollector, contextText, statusText, summarize } from './collector.js';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';

const { defineTool } = await importDshPackage('dsh-tools');

export const name = 'dsh-machine-senses';
export const inject = ['tools', 'systemPrompt'];

export function apply(ctx) {
  const collector = new MachineCollector().start();
  ctx.effect(() => () => collector.stop(), 'machine-senses: sampler');

  ctx.provide?.('machineSenses', {
    contextText({ detail = false, detailOnAlert = false } = {}) {
      return statusText(collector.latest, Date.now(), detail === true, detailOnAlert === true);
    },
  });

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'machine_senses',
    description: '只读采样运行 DSH 的 Linux 服务器：真实风扇转速、CPU/GPU/硬盘温度、CPU使用率、系统负载、内存。问你所在服务器热不热、风扇转不转、忙不忙时用。不是主人的主力机、室温或身体感受。不能控制风扇，也不能执行命令。',
    parameters: {
      detail: { type: 'string', enum: ['summary', 'full'], description: '默认summary；full包含未标定的主板通道和各核心温度。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    timeoutMs: 5000,
    async execute(args, exec) {
      const snapshot = await collector.fresh(exec?.signal);
      return args.detail === 'full' ? { ...snapshot, notes: summarize(snapshot).notes } : summarize(snapshot);
    },
  })), 'machine-senses: tool');

  ctx.effect(() => ctx.systemPrompt.context({
    name: 'machine-senses: current-machine',
    order: 250,
    interpolate: false,
    text: () => contextText(collector.latest),
  }), 'machine-senses: context');

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'machine-senses: guidance',
    order: 3150,
    interpolate: false,
    text: ({ scope }) => '机器感官来自这台Linux服务器的只读采样。' + (ctx.tools.get('machine_senses', scope) ? '需要最新或详细数据用machine_senses。' : '') + '只谈实际可读的指标；风扇通道未对应实体，零RPM不能当作坏风扇，未确认的AUXTIN不能当作CPU高温。它不是室温或生物身体；不要每句话播报，不要把短时采样写成长期用户偏好。',
  }), 'machine-senses: guidance');

  ctx.logger?.info?.('[machine-senses] 只读机器感官已加载；采样间隔5秒，无新增端口');
}

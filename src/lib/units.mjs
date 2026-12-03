// 单位换算：配置中的物理量不得混同。读数原值与单位保留，证据统一归一到 Pa。
export function toPa(value, unit) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('读值必须是有限数值');
  }
  switch (unit) {
    case 'Pa':
      return value;
    case 'kPa':
      return value * 1000;
    default:
      throw new Error(`不支持的压力单位：${unit}`);
  }
}

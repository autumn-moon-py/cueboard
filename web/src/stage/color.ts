export function argbToCss(value: number | null | undefined): string {
  if (value == null) {
    return "#ffffff";
  }
  const packed = value >>> 0;
  const a = (packed >>> 24) & 0xff;
  const r = (packed >>> 16) & 0xff;
  const g = (packed >>> 8) & 0xff;
  const b = packed & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

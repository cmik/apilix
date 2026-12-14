import type { LoadReport, LoadSeriesPoint } from './load-runner';
export function buildLoadReportHtml(report: LoadReport, options?: { theme?: 'dark' | 'light' | 'auto' }): string;
export function lineChartSvg(series: LoadSeriesPoint[], lines: Array<{ key: keyof LoadSeriesPoint; label: string; color?: string }>, unit?: string): string;
export function downsample(series: LoadSeriesPoint[], max?: number): LoadSeriesPoint[];

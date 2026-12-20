import type { System1Config } from '../shared/types';

export type System1Action =
  | 'CLICK'
  | 'TYPE_TEXT'
  | 'SELECT'
  | 'SCROLL_UP'
  | 'SCROLL_DOWN'
  | 'WAIT'
  | 'DONE'
  | 'BLOCKED';

export interface System1Element {
  ref: string;
  role: string;
  name: string;
  tag?: string;
  inView?: boolean;
  value?: string;
  options?: { value: string; label: string }[];
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface System1DecisionRequest {
  goal: string;
  elements: System1Element[];
  pageUrl?: string;
  pageTitle?: string;
  pageText?: string;
  scrollY?: number;
  scrollMax?: number;
  recentActions?: string[];
  stepContext?: string;
  /** 可选页面视口截图 (如 data:image/jpeg;base64,...) */
  screenshot?: string;
  screenshotWidth?: number;
  screenshotHeight?: number;
}

export interface System1DecisionResponse {
  action: System1Action;
  targetRef?: string;
  /** 本次截图的图像像素坐标，执行时再换算为 CSS 坐标。 */
  coordinate?: [number, number];
  /** 目标边界框 { x, y, w, h } */
  box?: { x: number; y: number; w: number; h: number };
  text?: string;
  confidence: number;
  rationale?: string;
  latencyMs?: number;
  model?: string;
}

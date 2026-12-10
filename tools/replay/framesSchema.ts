import type { BaselineEvent } from '../../app/src/brain/map/BaselineMapper';
import type { Pose } from '../../app/src/brain/map/params';
import type { SlamEvent } from '../../app/src/brain/slam';
import type { SessionLine } from '../../app/src/recorder/schema';

type NavigationSnapshot = {
  plannedRoute?: [number, number][];
  frontiers?: [number, number][];
};

export type NavigationBrainLine = Extract<SessionLine, { k: 'brain' }> & {
  plannedRoute?: readonly (readonly [number, number])[];
  frontiers?: readonly (readonly [number, number])[];
  /** A software-generated contact mapped at this tick, with no corresponding RX or collision line. */
  softCollision?: true;
};

export type FrameChunk = { cx: number; cy: number; rev: number; q: number[] };
export type FrameCollision = { x: number; y: number; known: boolean; t: number };
export type FrameMark = { t: number; label: string };

export type FramesMeta = {
  k: 'meta';
  version: 1;
  seed: number;
  roomId: string | null;
  res: number;
  chunkSize: number;
  intervalMs: number;
  /** Look up an RGBA tuple with index q - minQ. */
  palette: { minQ: number; rgba: readonly (readonly [number, number, number, number])[] };
};

export type Frame = {
  k: 'frame';
  t: number;
  pose: Readonly<Pose>;
  rawPose: Readonly<Pose>;
  mode: string;
  fullRefresh: boolean;
  chunks: FrameChunk[];
  collisions: FrameCollision[];
  events: (BaselineEvent | SlamEvent)[];
  marks: FrameMark[];
  /** Interleaved x, y, weight triples. */
  particles?: number[];
  spread?: { posM: number; angRad: number };
  confidence?: number;
} & NavigationSnapshot;

export type FramesLine = FramesMeta | Frame;

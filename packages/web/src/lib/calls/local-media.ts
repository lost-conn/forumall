/**
 * Capturing this client's own media for a call (§9.5): the microphone, a
 * camera, a screen share and the screen share's audio. Pure helpers over an
 * injected {@link MediaDevicesLike} (the browser's `navigator.mediaDevices`, a
 * fake in tests); the call controller (`call-controller.ts`) decides when a
 * captured track is handed to the engine.
 */
import type { TrackSource } from "./engine.ts";

/** The part of `navigator.mediaDevices` a call uses. */
export interface MediaDevicesLike {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  getDisplayMedia?(options?: DisplayMediaStreamOptions): Promise<MediaStream>;
}

/** The tracks this client holds for a call, one per source (`null` = none). */
export type LocalTracks = Record<TrackSource, MediaStreamTrack | null>;

export function noLocalTracks(): LocalTracks {
  return { microphone: null, camera: null, screen: null, screenAudio: null };
}

/** The browser's media devices, or `null` where there are none (no secure context, tests). */
export function browserMediaDevices(): MediaDevicesLike | null {
  return (globalThis.navigator?.mediaDevices as MediaDevicesLike | undefined) ?? null;
}

/** Why a capture failed, in words for the person (the browser's own error name kept in `name`). */
export class CaptureError extends Error {
  constructor(
    readonly source: TrackSource,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "CaptureError";
  }
}

function deviceConstraint(deviceId: string | undefined): MediaTrackConstraints | boolean {
  return deviceId ? { deviceId: { exact: deviceId } } : true;
}

function describeFailure(what: string, error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return `Permission to use the ${what} was denied.`;
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return `No ${what} was found.`;
  }
  if (name === "NotReadableError") return `The ${what} is in use by another application.`;
  return `The ${what} could not be started.`;
}

/** Stop every track of `stream` but `keep`. */
function stopOthers(stream: MediaStream, keep: (MediaStreamTrack | null)[]): void {
  for (const track of stream.getTracks()) if (!keep.includes(track)) track.stop();
}

async function captureOne(
  devices: MediaDevicesLike | null,
  source: "microphone" | "camera",
  deviceId: string | undefined,
): Promise<MediaStreamTrack> {
  const what = source === "microphone" ? "microphone" : "camera";
  if (!devices) throw new CaptureError(source, `This browser cannot use a ${what} here.`);
  let stream: MediaStream;
  try {
    stream = await devices.getUserMedia(
      source === "microphone"
        ? { audio: deviceConstraint(deviceId) }
        : { video: deviceConstraint(deviceId) },
    );
  } catch (error) {
    throw new CaptureError(source, describeFailure(what, error), error);
  }
  const track =
    (source === "microphone" ? stream.getAudioTracks() : stream.getVideoTracks())[0] ?? null;
  stopOthers(stream, [track]);
  if (!track) throw new CaptureError(source, `No ${what} was found.`);
  return track;
}

/** Capture a microphone track (`deviceId` = a particular input). */
export function captureMicrophone(
  devices: MediaDevicesLike | null,
  deviceId?: string,
): Promise<MediaStreamTrack> {
  return captureOne(devices, "microphone", deviceId);
}

/** Capture a camera track (`deviceId` = a particular camera). */
export function captureCamera(
  devices: MediaDevicesLike | null,
  deviceId?: string,
): Promise<MediaStreamTrack> {
  return captureOne(devices, "camera", deviceId);
}

/**
 * Capture a screen share: its video track, and its audio track (`screenAudio`)
 * when the person chose to share one.
 */
export async function captureScreen(
  devices: MediaDevicesLike | null,
): Promise<{ video: MediaStreamTrack; audio: MediaStreamTrack | null }> {
  if (!devices?.getDisplayMedia) {
    throw new CaptureError("screen", "This browser cannot share a screen here.");
  }
  let stream: MediaStream;
  try {
    stream = await devices.getDisplayMedia({ video: true, audio: true });
  } catch (error) {
    throw new CaptureError("screen", describeFailure("screen share", error), error);
  }
  const video = stream.getVideoTracks()[0] ?? null;
  const audio = stream.getAudioTracks()[0] ?? null;
  stopOthers(stream, [video, audio]);
  if (!video) {
    audio?.stop();
    throw new CaptureError("screen", "No screen was chosen.");
  }
  return { video, audio };
}

/** Stop a track if there is one (idempotent: a stopped track stays stopped). */
export function stopTrack(track: MediaStreamTrack | null | undefined): void {
  track?.stop();
}

/**
 * Call `handler` once when `track` ends by itself (the browser's "Stop
 * sharing" button, a camera unplugged). Returns what removes the listener.
 */
export function onTrackEnded(track: MediaStreamTrack, handler: () => void): () => void {
  const listener = (): void => handler();
  track.addEventListener("ended", listener, { once: true });
  return () => track.removeEventListener("ended", listener);
}

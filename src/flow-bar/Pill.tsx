import { useRef, type PointerEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { flowBarControl, flowBarDrag, type BarControl, type DictationState } from "../lib/ipc";

interface PillProps {
  state: DictationState;
  levels: number[];
  error: boolean;
  /** Privacy mode is on: a dot shows it (PRIV-03). */
  privacy: boolean;
}

const send = (control: BarControl) => () => void flowBarControl(control).catch(() => undefined);

/** Movement that turns a press on the resting bar into a drag, in pixels. */
const DRAG_THRESHOLD = 8;

/** Dragging the resting bar moves it; on release it docks to the nearest edge (BAR-05). */
function useDrag() {
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const frame = useRef(0);
  return {
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) {
        return;
      }
      start.current = { x: event.screenX, y: event.screenY };
      moved.current = false;
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const from = start.current;
      if (!from) {
        return;
      }
      const distance = Math.hypot(event.screenX - from.x, event.screenY - from.y);
      if (!moved.current && distance < DRAG_THRESHOLD) {
        return;
      }
      if (!moved.current) {
        moved.current = true;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic events in tests or detached pointers may not support capture.
        }
      }
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => void flowBarDrag(false).catch(() => undefined));
    },
    onPointerUp: () => {
      start.current = null;
      if (moved.current) {
        cancelAnimationFrame(frame.current);
        void flowBarDrag(true).catch(() => undefined);
      }
    },
    onPointerCancel: () => {
      start.current = null;
      if (moved.current) {
        moved.current = false;
        cancelAnimationFrame(frame.current);
        void flowBarDrag(true).catch(() => undefined);
      }
    },
    /** A press that became a drag is no click. */
    wasDrag: () => {
      const dragged = moved.current;
      moved.current = false;
      return dragged;
    },
  };
}

export function Pill({ state, levels, error, privacy }: PillProps) {
  const { t } = useTranslation();
  const drag = useDrag();
  const label = (text: string) => (privacy ? t("bar.privacy", { label: text }) : text);
  const dot = privacy && <span className="privacy-dot" aria-hidden="true" />;
  switch (state.phase) {
    case "idle":
      return (
        <button
          type="button"
          className={error ? "pill pill-idle pill-error" : "pill pill-idle"}
          aria-label={label(t("bar.start"))}
          title={t("bar.startHint")}
          onPointerDown={drag.onPointerDown}
          onPointerMove={drag.onPointerMove}
          onPointerUp={drag.onPointerUp}
          onPointerCancel={drag.onPointerCancel}
          onClick={() => {
            if (!drag.wasDrag()) {
              send("start")();
            }
          }}
        >
          {dot}
          <svg
            className="pill-idle-mic"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="6" y="2" width="4" height="7" rx="2" fill="currentColor" stroke="none" />
            <path d="M4.25 7.5a3.75 3.75 0 0 0 7.5 0" />
            <path d="M8 11.25v2.5M6 13.75h4" />
          </svg>
        </button>
      );
    case "recording":
      return (
        <div
          className={state.command ? "pill pill-recording pill-command" : "pill pill-recording"}
          role="group"
          aria-label={label(state.command ? t("bar.command") : t("bar.recording"))}
        >
          {dot}
          <ControlButton label={t("bar.cancel")} onClick={send("cancel")}>
            <path d="M4 4l8 8M12 4l-8 8" />
          </ControlButton>
          <Waveform levels={levels} />
          {state.mode === "locked" ? (
            <ControlButton label={t("bar.stop")} className="control-stop" onClick={send("stop")}>
              <rect x="4" y="4" width="8" height="8" rx="1.5" />
            </ControlButton>
          ) : (
            <ControlButton label={t("bar.done")} onClick={send("confirm")}>
              <path d="M3.5 8.5l3 3 6-7" />
            </ControlButton>
          )}
        </div>
      );
    case "processing":
      return (
        <div
          className="pill pill-processing"
          role="status"
          aria-label={label(t("bar.transcribing"))}
        >
          {dot}
          <span className="dot" />
          <span className="dot" />
          <span className="dot" />
        </div>
      );
  }
}

interface ControlButtonProps {
  label: string;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}

function ControlButton({ label, className, onClick, children }: ControlButtonProps) {
  return (
    <button
      type="button"
      className={className ? `control ${className}` : "control"}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}

function Waveform({ levels }: { levels: number[] }) {
  return (
    <div className="waveform" aria-hidden="true">
      {levels.map((level, index) => (
        <span
          key={index}
          className="bar"
          style={{ transform: `scaleY(${Math.max(0.12, Math.min(1, level))})` }}
        />
      ))}
    </div>
  );
}

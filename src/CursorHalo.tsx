import { useEffect, useRef } from "react";

export function CursorHalo() {
  const cursorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const cursor = cursorRef.current;
    if (!cursor || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;

    const move = (event: PointerEvent) => {
      cursor.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0) translate(-50%, -50%)`;
    };
    const hover = (event: PointerEvent) => {
      const target = event.target;
      cursor.classList.toggle("cursor-halo-active", target instanceof Element && Boolean(target.closest("a, button, input, [role='button']")));
    };
    const down = () => cursor.classList.add("cursor-halo-pressed");
    const up = () => cursor.classList.remove("cursor-halo-pressed");

    window.addEventListener("pointermove", move, { passive: true });
    document.addEventListener("pointerover", hover, { passive: true });
    document.addEventListener("pointerdown", down, { passive: true });
    document.addEventListener("pointerup", up, { passive: true });
    return () => {
      window.removeEventListener("pointermove", move);
      document.removeEventListener("pointerover", hover);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
    };
  }, []);

  return <div ref={cursorRef} className="cursor-halo" aria-hidden="true"><span /></div>;
}

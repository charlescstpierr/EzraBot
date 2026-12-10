import { useEffect, useRef, useState } from "react";
import * as THREE from "three";

export type MascotLive = "thinking" | "writing";

let sheet: Promise<Document> | undefined;
function symbolSheet(): Promise<Document> {
  sheet ??= fetch("/assets/symbols.svg")
    .then((r) => {
      if (!r.ok) throw new Error(`symbols.svg: ${r.status}`);
      return r.text();
    })
    .then((raw) => new DOMParser().parseFromString(raw, "image/svg+xml"))
    .catch((error: unknown) => {
      sheet = undefined;
      throw error;
    });
  return sheet;
}

function faceMarkup(doc: Document, shape: string): string | null {
  const symbol = doc.getElementById(`profile-${shape}`);
  if (!symbol) return null;
  const face = symbol.cloneNode(true) as Element;
  face.lastElementChild?.setAttribute("class", "mascot-eyes");
  return face.innerHTML;
}

export function Mascot({
  shape = "sprout",
  color = "#8de343",
  size = 40,
  animated = false,
  live,
}: {
  shape?: string;
  color?: string;
  size?: number;
  animated?: boolean;
  live?: MascotLive;
}) {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(onChange);
      return () => mq.removeListener?.(onChange);
    }
  }, []);
  const host = useRef<HTMLSpanElement>(null);
  const [ready, setReady] = useState(false);
  const state = live && !reduced ? live : "static";
  const moving = state !== "static";
  const [face, setFace] = useState<{ shape: string; markup: string | null }>();
  const [paused, setPaused] = useState(
    () => typeof document !== "undefined" && document.hidden,
  );
  useEffect(() => {
    if (!moving) return;
    let current = true;
    symbolSheet()
      .then(
        (doc) => faceMarkup(doc, shape),
        () => null,
      )
      .then((markup) => current && setFace({ shape, markup }));
    return () => {
      current = false;
    };
  }, [shape, moving]);
  useEffect(() => {
    const node = host.current;
    if (!moving || !node) return;
    let visible = true;
    const update = () => setPaused(!visible || document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      update();
    });
    observer.observe(node);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [moving]);
  useEffect(() => {
    if (!animated || !host.current || reduced) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    } catch {
      return;
    }
    const node = host.current;
    let disposed = false,
      frame = 0;
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-50, 50, 45, -45, 0.1, 100);
    camera.position.z = 10;
    renderer.setSize(size, size * 0.9);
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    node.appendChild(renderer.domElement);
    const material = new THREE.MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
    });
    const geometry = new THREE.PlaneGeometry(100, 90);
    const mesh = new THREE.Mesh(geometry, material);
    scene.add(mesh);
    let texture: THREE.Texture | undefined;
    symbolSheet()
      .then((doc) => {
        if (disposed) return;
        const symbol = doc.getElementById(`profile-${shape}`);
        if (!symbol) throw Error("Mascotte inconnue");
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="360" viewBox="0 0 100 90">${symbol.innerHTML.replace(/var\(--bot-color,[^)]+\)/g, color)}</svg>`;
        const url =
          "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
        new THREE.TextureLoader().load(
          url,
          (t) => {
            if (disposed) {
              t.dispose();
              return;
            }
            texture = t;
            t.colorSpace = THREE.SRGBColorSpace;
            material.map = t;
            material.needsUpdate = true;
            setReady(true);
            draw();
          },
          undefined,
          () => {},
        );
      })
      .catch(() => {});
    function draw() {
      if (disposed || document.hidden) return;
      const t = performance.now() / 1000;
      mesh.rotation.z = Math.sin(t * 0.8) * 0.025;
      mesh.scale.setScalar(1 + Math.sin(t * 1.6) * 0.012);
      renderer.render(scene, camera);
      frame = requestAnimationFrame(draw);
    }
    const visibility = () => {
      cancelAnimationFrame(frame);
      if (!document.hidden && texture) draw();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", visibility);
      geometry.dispose();
      material.dispose();
      texture?.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      setReady(false);
    };
  }, [shape, color, size, animated, reduced]);
  const style = {
    "--bot-color": color,
    visibility: ready ? "hidden" : "visible",
  } as React.CSSProperties;
  return (
    <span
      ref={host}
      className="mascot"
      style={{ width: size, height: size * 0.9 }}
      aria-hidden="true"
      data-mascot-state={state}
      data-paused={moving && paused ? "" : undefined}
    >
      {moving && face?.shape === shape && face.markup ? (
        <svg
          viewBox="0 0 100 90"
          style={style}
          dangerouslySetInnerHTML={{ __html: face.markup }}
        />
      ) : (
        <svg viewBox="0 0 100 90" style={style}>
          <use href={`/assets/symbols.svg#profile-${shape}`} />
        </svg>
      )}
    </span>
  );
}

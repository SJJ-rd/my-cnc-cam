import React, { useEffect, useRef, useState, useMemo } from "react";

// 材質與刀具配置
const MAT_LIB = {
  aluminum: { name: "鋁合金 (Aluminum)", vc: 250 },
  carbonSteel: { name: "中碳鋼 (S45C)", vc: 120 },
  stainless: { name: "不鏽鋼 (SUS304)", vc: 80 },
};

const INITIAL_TOOLS = [
  { id: 1, name: "T01 粗車刀 (0.8R)", r: 0.8, color: "#ffeb3b", code: "0101" },
  { id: 2, name: "T02 精車刀 (0.4R)", r: 0.4, color: "#00e5ff", code: "0202" },
];

const CncWorkspace = () => {
  // --- 核心狀態 ---
  const [mode, setMode] = useState("PAN"); // PAN, DRAW_LINE, DRAW_ARC, TRIM
  const [paths, setPaths] = useState([]);
  const [offsetDist, setOffsetDist] = useState(2.0);
  const [isOrtho, setIsOrtho] = useState(false);
  const [activeToolIdx, setActiveToolIdx] = useState(0);
  const [isSnapped, setIsSnapped] = useState(false);
  const [gcodeOutput, setGcodeOutput] = useState("");

  // 環境設定
  const [stock, setStock] = useState({ od: 100, length: 150 });
  const [chuck, setChuck] = useState({ z: -120, dia: 140 });
  const [cam, setCam] = useState({
    materialId: "aluminum",
    doc: 2.0,
    finX: 0.5,
    finZ: 0.1,
    feed: 0.2,
  });

  const canvasRef = useRef(null);
  const cameraRef = useRef({
    x: window.innerWidth / 2 + 50,
    y: window.innerHeight / 2,
    zoom: 1.5,
  });
  const interactionRef = useRef({
    isDraggingPan: false,
    lastMouse: { x: 0, y: 0 },
    isDrawingContinuous: false,
    currentPt: null,
    arcPoints: [],
    hoverSeg: null,
  });

  const selectedTool = INITIAL_TOOLS[activeToolIdx];

  // --- 幾何核心：點到線段的最近距離 ---
  const getDistToSeg = (p, p1, p2) => {
    const l2 = Math.pow(p2.x - p1.x, 2) + Math.pow(p2.y - p1.y, 2);
    if (l2 === 0) return Math.hypot(p.x - p1.x, p.y - p1.y);
    let t = ((p.x - p1.x) * (p2.x - p1.x) + (p.y - p1.y) * (p2.y - p1.y)) / l2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(
      p.x - (p1.x + t * (p2.x - p1.x)),
      p.y - (p1.y + t * (p2.y - p1.y))
    );
  };

  const calculateArc = (p1, p2, p3) => {
    const temp = p2.x * p2.x + p2.y * p2.y;
    const bc = (p1.x * p1.x + p1.y * p1.y - temp) / 2;
    const cd = (temp - p3.x * p3.x - p3.y * p3.y) / 2;
    const det = (p1.x - p2.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p2.y);
    if (Math.abs(det) < 1e-6) return null;
    const cx = (bc * (p2.y - p3.y) - cd * (p1.y - p2.y)) / det;
    const cy = ((p1.x - p2.x) * cd - (p2.x - p3.x) * bc) / det;
    const radius = Math.hypot(p2.x - cx, p2.y - cy);
    return {
      cx,
      cy,
      radius,
      startAngle: Math.atan2(p1.y - cy, p1.x - cx),
      endAngle: Math.atan2(p3.y - cy, p3.x - cx),
      ccw: (p2.x - p1.x) * (p3.y - p2.y) - (p2.y - p1.y) * (p3.x - p2.x) < 0,
    };
  };

  // G71 粗車模擬
  const roughLines = useMemo(() => {
    if (paths.length === 0 || paths[0].points.length < 2) return [];
    const main = paths[0].points;
    const lines = [];
    for (let d = stock.od; d > 0; d -= cam.doc * 2) {
      const r = -d / 2;
      let zE = -stock.length;
      for (let i = 0; i < main.length - 1; i++) {
        const p1 = main[i],
          p2 = main[i + 1];
        if (r >= Math.min(p1.y, p2.y) && r <= Math.max(p1.y, p2.y)) {
          zE = Math.max(
            zE,
            p1.x + (p2.x - p1.x) * ((r - p1.y) / (p2.y - p1.y || 1))
          );
        }
      }
      if (d <= Math.abs(main[0].y * 2) + cam.finX) break;
      lines.push({ r, zS: 2, zE: zE + cam.finZ });
    }
    return lines;
  }, [paths, stock, cam]);

  // --- 功能函式 ---
  const trimSegment = (pIdx, ptIdx) => {
    setPaths((prev) => {
      const n = JSON.parse(JSON.stringify(prev));
      if (!n[pIdx]) return prev;
      // 修剪邏輯：將路徑在該段切斷，符合 CAD 直覺
      const headPoints = n[pIdx].points.slice(0, ptIdx + 1);
      const tailPoints = n[pIdx].points.slice(ptIdx + 2);
      const newPaths = [...n.filter((_, i) => i !== pIdx)];
      if (headPoints.length > 0)
        newPaths.push({ id: Date.now(), points: headPoints });
      if (tailPoints.length > 0)
        newPaths.push({ id: Date.now() + 1, points: tailPoints });
      return newPaths.filter((p) => p.points.length > 0);
    });
    interactionRef.current.hoverSeg = null;
  };

  const updatePoint = (pIdx, ptIdx, z, x) => {
    setPaths((prev) => {
      const n = JSON.parse(JSON.stringify(prev));
      if (!n[pIdx] || !n[pIdx].points[ptIdx + 1]) return prev;
      const pt = n[pIdx].points[ptIdx + 1];
      const dz = z - pt.x,
        dx = -x / 2 - pt.y;
      for (let i = ptIdx + 1; i < n[pIdx].points.length; i++) {
        n[pIdx].points[i].x += dz;
        n[pIdx].points[i].y += dx;
        if (n[pIdx].points[i].type === "arc") {
          n[pIdx].points[i].cx += dz;
          n[pIdx].points[i].cy += dx;
        }
      }
      return n;
    });
  };

  const applyOffset = () => {
    if (paths.length === 0) return;
    setPaths((prev) => {
      const n = JSON.parse(JSON.stringify(prev));
      const last = n[n.length - 1];
      const newPts = last.points.map((pt) => ({
        ...pt,
        y: pt.y - offsetDist / 2,
      }));
      n.push({ id: Date.now(), points: newPts, isOffset: true });
      return n;
    });
  };

  const generateGCode = () => {
    if (paths.length === 0) return;
    const p = paths[0].points;
    let g = `O1000 (GEMINI MASTER)\nT${selectedTool.code}\nG96 S${
      MAT_LIB[cam.materialId].vc
    } M03\nG00 X${stock.od + 10} Z5.0\n`;
    g += `G71 U${cam.doc} R1.0\nG71 P100 Q200 U${cam.finX} W${cam.finZ} F${
      cam.feed
    }\nN100 G00 X${(-p[0].y * 2).toFixed(3)} Z${p[0].x.toFixed(3)}\n`;
    p.slice(1).forEach((pt) => {
      const cmd = pt.type === "arc" ? (pt.ccw ? "G03" : "G02") : "G01";
      g += `${cmd} X${(-pt.y * 2).toFixed(3)} Z${pt.x.toFixed(3)}${
        pt.type === "arc" ? ` R${pt.radius.toFixed(3)}` : ""
      }${pt.c ? `,C${pt.c}` : ""}${pt.r ? `,R${pt.r}` : ""}\n`;
    });
    g += `N200 G40 X${stock.od + 2}\nM30`;
    setGcodeOutput(g);
  };

  useEffect(() => {
    const canvas = canvasRef.current,
      ctx = canvas.getContext("2d");
    const s2w = (sx, sy) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: (sx - r.left - cameraRef.current.x) / cameraRef.current.zoom,
        y: (sy - r.top - cameraRef.current.y) / cameraRef.current.zoom,
      };
    };

    const draw = () => {
      canvas.width = canvas.parentElement.clientWidth;
      canvas.height = canvas.parentElement.clientHeight;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.translate(cameraRef.current.x, cameraRef.current.y);
      ctx.scale(cameraRef.current.zoom, cameraRef.current.zoom);

      // 1. 軸線網格
      ctx.strokeStyle = "#222";
      ctx.lineWidth = 1 / cameraRef.current.zoom;
      ctx.beginPath();
      for (let i = -2000; i <= 2000; i += 50) {
        ctx.moveTo(i, -2000);
        ctx.lineTo(i, 2000);
        ctx.moveTo(-2000, i);
        ctx.lineTo(2000, i);
      }
      ctx.stroke();

      // 2. 軸向與箭頭
      ctx.lineWidth = 2 / cameraRef.current.zoom;
      ctx.strokeStyle = "#007bff";
      ctx.beginPath();
      ctx.moveTo(-2000, 0);
      ctx.lineTo(2000, 0);
      ctx.stroke();
      ctx.strokeStyle = "#ff5722";
      ctx.beginPath();
      ctx.moveTo(0, -2000);
      ctx.lineTo(0, 2000);
      ctx.stroke();

      const sz = 10 / cameraRef.current.zoom;
      ctx.fillStyle = "#ff5722";
      ctx.beginPath();
      ctx.moveTo(0, -400);
      ctx.lineTo(-sz, -385);
      ctx.lineTo(sz, -385);
      ctx.fill();
      ctx.fillStyle = "#007bff";
      ctx.beginPath();
      ctx.moveTo(400, 0);
      ctx.lineTo(385, -sz);
      ctx.lineTo(385, sz);
      ctx.fill();

      // 3. 原點發光與夾頭
      ctx.strokeStyle = isSnapped ? "#ffeb3b" : "red";
      ctx.beginPath();
      ctx.arc(0, 0, 8 / cameraRef.current.zoom, 0, 7);
      ctx.stroke();
      ctx.fillStyle = "rgba(60,60,60,0.6)";
      ctx.fillRect(chuck.z - 500, -chuck.dia / 2, 500, chuck.dia);
      ctx.strokeStyle = "rgba(255,235,59,0.2)";
      roughLines.forEach((l) => {
        ctx.beginPath();
        ctx.moveTo(l.zS, l.r);
        ctx.lineTo(l.zE, l.r);
        ctx.stroke();
      });

      // 4. 路徑繪製
      paths.forEach((p, pIdx) => {
        ctx.strokeStyle = p.isOffset ? "#00FFFF" : "#00FF00";
        ctx.lineWidth = 3 / cameraRef.current.zoom;
        ctx.beginPath();
        p.points.forEach((pt, i) => {
          if (i === 0) ctx.moveTo(pt.x, pt.y);
          else if (pt.type === "arc")
            ctx.arc(
              pt.cx,
              pt.cy,
              pt.radius,
              pt.startAngle,
              pt.endAngle,
              pt.ccw
            );
          else ctx.lineTo(pt.x, pt.y);
        });
        ctx.stroke();

        // 🔥 修剪模式：高亮最近線段
        if (mode === "TRIM" && interactionRef.current.hoverSeg?.pIdx === pIdx) {
          const idx = interactionRef.current.hoverSeg.ptIdx;
          if (p.points[idx] && p.points[idx + 1]) {
            ctx.beginPath();
            ctx.strokeStyle = "#ff4444";
            ctx.lineWidth = 6 / cameraRef.current.zoom;
            ctx.moveTo(p.points[idx].x, p.points[idx].y);
            ctx.lineTo(p.points[idx + 1].x, p.points[idx + 1].y);
            ctx.stroke();
          }
        }
        // 節點 C/R 標註
        p.points.forEach((pt) => {
          if (pt.c || pt.r) {
            ctx.fillStyle = "#ff00ff";
            ctx.font = `${11 / cameraRef.current.zoom}px monospace`;
            ctx.fillText(
              pt.c ? `C${pt.c}` : `R${pt.r}`,
              pt.x + 5 / cameraRef.current.zoom,
              pt.y - 5 / cameraRef.current.zoom
            );
          }
        });
      });

      // 刀尖預覽
      if (interactionRef.current.currentPt) {
        const cp = interactionRef.current.currentPt;
        ctx.fillStyle = selectedTool.color + "33";
        ctx.beginPath();
        ctx.arc(cp.x, cp.y, selectedTool.r, 0, 7);
        ctx.fill();
      }
      ctx.restore();
    };

    const handleMouseDown = (e) => {
      const world = s2w(e.clientX, e.clientY);
      const w =
        Math.hypot(world.x, world.y) < 15 / cameraRef.current.zoom
          ? { x: 0, y: 0 }
          : world;

      if (mode === "TRIM" && interactionRef.current.hoverSeg)
        trimSegment(
          interactionRef.current.hoverSeg.pIdx,
          interactionRef.current.hoverSeg.ptIdx
        );
      else if (mode === "PAN") {
        interactionRef.current.isDraggingPan = true;
        interactionRef.current.lastMouse = { x: e.clientX, y: e.clientY };
      } else if (mode === "DRAW_LINE") {
        setPaths((prev) => {
          const n = [...prev];
          let p = { ...w, c: 0, r: 0 };
          if (
            isOrtho &&
            interactionRef.current.isDrawingContinuous &&
            n.length > 0
          ) {
            const l = n[n.length - 1].points.slice(-1)[0];
            if (Math.abs(p.x - l.x) > Math.abs(p.y - l.y)) p.y = l.y;
            else p.x = l.x;
          }
          if (!interactionRef.current.isDrawingContinuous || n.length === 0)
            n.push({ id: Date.now(), points: [p] });
          else n[n.length - 1].points.push(p);
          return n;
        });
        interactionRef.current.isDrawingContinuous = true;
      } else if (mode === "DRAW_ARC") {
        const s = interactionRef.current;
        s.arcPoints.push(w);
        if (s.arcPoints.length === 3) {
          const [p1, p2, p3] = [...s.arcPoints]; // 快照點
          const arc = calculateArc(p1, p2, p3);
          if (arc)
            setPaths((prev) => {
              const n = [...prev];
              const p = { x: p3.x, y: p3.y, type: "arc", ...arc, c: 0, r: 0 };
              if (n.length === 0)
                n.push({ id: Date.now(), points: [{ x: p1.x, y: p1.y }, p] });
              else {
                n[n.length - 1].points.push({ x: p1.x, y: p1.y });
                n[n.length - 1].points.push(p);
              }
              return n;
            });
          s.arcPoints = [];
          interactionRef.current.isDrawingContinuous = true;
        }
      }
      requestAnimationFrame(draw);
    };

    const handleMouseMove = (e) => {
      const w = s2w(e.clientX, e.clientY);
      interactionRef.current.currentPt = w;
      const snapped =
        Math.hypot(w.x, w.y) < 15 / cameraRef.current.zoom
          ? { x: 0, y: 0, s: true }
          : { ...w, s: false };
      setIsSnapped(snapped.s);
      const hz = document.getElementById("hz"),
        hx = document.getElementById("hx");
      if (hz) hz.innerText = `Z: ${snapped.x.toFixed(3)}`;
      if (hx) hx.innerText = `X(直): ${(-snapped.y * 2).toFixed(3)}`;

      if (mode === "TRIM") {
        let found = null;
        let minDist = 10 / cameraRef.current.zoom;
        paths.forEach((p, pIdx) => {
          for (let i = 0; i < p.points.length - 1; i++) {
            const d = getDistToSeg(w, p.points[i], p.points[i + 1]);
            if (d < minDist) {
              minDist = d;
              found = { pIdx, ptIdx: i };
            }
          }
        });
        interactionRef.current.hoverSeg = found;
      }
      if (mode === "PAN" && interactionRef.current.isDraggingPan) {
        cameraRef.current.x += e.clientX - interactionRef.current.lastMouse.x;
        cameraRef.current.y += e.clientY - interactionRef.current.lastMouse.y;
        interactionRef.current.lastMouse = { x: e.clientX, y: e.clientY };
      }
      requestAnimationFrame(draw);
    };

    canvas.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener(
      "mouseup",
      () => (interactionRef.current.isDraggingPan = false)
    );
    requestAnimationFrame(draw);
    return () => canvas.removeEventListener("mousedown", handleMouseDown);
  }, [mode, paths, stock, cam, isOrtho, roughLines, isSnapped]);

  return (
    <div
      style={{
        display: "flex",
        width: "100vw",
        height: "100vh",
        backgroundColor: "#1e1e1e",
        color: "white",
        overflow: "hidden",
      }}
    >
      <div style={{ flexGrow: 1, position: "relative" }}>
        <canvas
          ref={canvasRef}
          style={{ display: "block", width: "100%", height: "100%" }}
        />
        <div
          style={{
            position: "absolute",
            top: 15,
            left: 15,
            display: "flex",
            gap: "8px",
            flexWrap: "wrap",
            backgroundColor: "rgba(0,0,0,0.6)",
            padding: "10px",
            borderRadius: "8px",
            zIndex: 10,
          }}
        >
          <button
            onClick={() => {
              setMode("PAN");
              interactionRef.current.isDrawingContinuous = false;
            }}
            style={{
              background: mode === "PAN" ? "#007bff" : "#444",
              border: "none",
              color: "white",
              padding: "8px 12px",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            ✋ 平移
          </button>
          <button
            onClick={() => setMode("DRAW_LINE")}
            style={{
              background: mode === "DRAW_LINE" ? "#28a745" : "#444",
              border: "none",
              color: "white",
              padding: "8px 12px",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            ✏️ 直線
          </button>
          <button
            onClick={() => setMode("DRAW_ARC")}
            style={{
              background: mode === "DRAW_ARC" ? "#e83e8c" : "#444",
              border: "none",
              color: "white",
              padding: "8px 12px",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            🔄 圓弧
          </button>
          <button
            onClick={() => setMode("TRIM")}
            style={{
              background: mode === "TRIM" ? "#ff4444" : "#444",
              border: "none",
              color: "white",
              padding: "8px 12px",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            ✂️ 修剪
          </button>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "5px",
              background: "#333",
              padding: "2px 8px",
              borderRadius: "4px",
              border: "1px solid #555",
            }}
          >
            <span style={{ fontSize: "11px", color: "#00ffff" }}>➡️ 偏移:</span>
            <input
              type="number"
              value={offsetDist}
              onChange={(e) => setOffsetDist(parseFloat(e.target.value))}
              style={{
                width: "40px",
                background: "#222",
                color: "#fff",
                border: "none",
                textAlign: "center",
              }}
            />
            <button
              onClick={applyOffset}
              style={{
                background: "#17a2b8",
                border: "none",
                color: "white",
                padding: "4px 8px",
                borderRadius: "3px",
                fontSize: "11px",
                cursor: "pointer",
              }}
            >
              執行
            </button>
          </div>
          <button
            onClick={() => {
              setPaths([]);
              interactionRef.current.isDrawingContinuous = false;
            }}
            style={{
              background: "#6c757d",
              border: "none",
              color: "white",
              padding: "8px 12px",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            ✖ 清除
          </button>
          <button
            onClick={() => {
              cameraRef.current = {
                x: window.innerWidth / 2 + 50,
                y: window.innerHeight / 2,
                zoom: 1.5,
              };
            }}
            style={{
              background: "#6f42c1",
              border: "none",
              color: "white",
              padding: "8px 12px",
              borderRadius: "4px",
              cursor: "pointer",
            }}
          >
            🔍 重設
          </button>
          <label
            style={{
              background: isOrtho ? "#ffc107" : "#444",
              color: isOrtho ? "#000" : "#fff",
              padding: "8px 12px",
              borderRadius: "4px",
              display: "flex",
              alignItems: "center",
              gap: "5px",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={isOrtho}
              onChange={(e) => setIsOrtho(e.target.checked)}
            />{" "}
            📐 正交
          </label>
        </div>
        <div
          style={{
            position: "absolute",
            bottom: 15,
            left: 15,
            fontFamily: "monospace",
            color: "#00FF00",
            fontSize: "14px",
            background: "rgba(0,0,0,0.5)",
            padding: "8px",
            borderRadius: "5px",
          }}
        >
          <div id="hz">Z: 0.000</div>
          <div id="hx">X(直): 0.000</div>
        </div>
      </div>
      <div
        style={{
          width: "420px",
          backgroundColor: "#252526",
          borderLeft: "1px solid #444",
          display: "flex",
          flexDirection: "column",
          overflowY: "auto",
        }}
      >
        <div style={{ padding: "15px", borderBottom: "1px solid #444" }}>
          <h3
            style={{ color: "#00FFFF", margin: "0 0 10px 0", fontSize: "16px" }}
          >
            ⚙️ 加工設定與刀具
          </h3>
          <div style={{ display: "flex", gap: "5px", marginBottom: "10px" }}>
            {INITIAL_TOOLS.map((t, i) => (
              <button
                key={t.id}
                onClick={() => setActiveToolIdx(i)}
                style={{
                  flexGrow: 1,
                  padding: "5px",
                  background: activeToolIdx === i ? t.color : "#444",
                  color: activeToolIdx === i ? "#000" : "#fff",
                  border: "none",
                  borderRadius: "3px",
                  fontSize: "10px",
                  cursor: "pointer",
                }}
              >
                {t.name}
              </button>
            ))}
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "8px",
              fontSize: "11px",
            }}
          >
            <label>
              外徑 OD:{" "}
              <input
                type="number"
                value={stock.od}
                onChange={(e) =>
                  setStock({ ...stock, od: parseFloat(e.target.value) })
                }
                style={{ width: "35px", background: "#333", color: "#fff" }}
              />
            </label>
            <label>
              切深 U:{" "}
              <input
                type="number"
                step="0.5"
                value={cam.doc}
                onChange={(e) =>
                  setCam({ ...cam, doc: parseFloat(e.target.value) })
                }
                style={{ width: "35px", background: "#333", color: "#00ff00" }}
              />
            </label>
            <label>
              精留 X:{" "}
              <input
                type="number"
                step="0.1"
                value={cam.finX}
                onChange={(e) =>
                  setCam({ ...cam, finX: parseFloat(e.target.value) })
                }
                style={{ width: "35px", background: "#333", color: "#ffc107" }}
              />
            </label>
          </div>
        </div>
        <div style={{ flexGrow: 1, padding: "15px" }}>
          <h4 style={{ margin: "0 0 10px 0", fontSize: "14px" }}>
            📋 特徵座標控制與 C/R
          </h4>
          {paths.map((p, pIdx) => (
            <div key={p.id}>
              {p.points.slice(0, -1).map((pt, i) => (
                <div
                  key={i}
                  style={{
                    background: "#333",
                    padding: "8px",
                    borderRadius: "5px",
                    marginBottom: "8px",
                    fontSize: "11px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      marginBottom: "5px",
                    }}
                  >
                    <span style={{ color: p.isOffset ? "#00ffff" : "#00ff00" }}>
                      {p.points[i + 1].type === "arc" ? "弧" : "線"} {i + 1}
                    </span>
                    <div>
                      Z:
                      <input
                        type="number"
                        value={p.points[i + 1].x.toFixed(1)}
                        onChange={(e) =>
                          updatePoint(
                            pIdx,
                            i,
                            parseFloat(e.target.value),
                            -p.points[i + 1].y * 2
                          )
                        }
                        style={{
                          width: "40px",
                          background: "#111",
                          color: "#fff",
                          border: "none",
                        }}
                      />
                      X:
                      <input
                        type="number"
                        value={(-p.points[i + 1].y * 2).toFixed(1)}
                        onChange={(e) =>
                          updatePoint(
                            pIdx,
                            i,
                            p.points[i + 1].x,
                            parseFloat(e.target.value)
                          )
                        }
                        style={{
                          width: "40px",
                          background: "#111",
                          color: "#fff",
                          border: "none",
                        }}
                      />
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: "8px", opacity: 0.8 }}>
                    C:{" "}
                    <input
                      type="number"
                      value={p.points[i + 1].c || 0}
                      onChange={(e) => {
                        const n = [...paths];
                        n[pIdx].points[i + 1].c = parseFloat(e.target.value);
                        setPaths(n);
                      }}
                      style={{
                        width: "30px",
                        background: "#222",
                        color: "#ff00ff",
                        border: "none",
                      }}
                    />
                    R:{" "}
                    <input
                      type="number"
                      value={p.points[i + 1].r || 0}
                      onChange={(e) => {
                        const n = [...paths];
                        n[pIdx].points[i + 1].r = parseFloat(e.target.value);
                        setPaths(n);
                      }}
                      style={{
                        width: "30px",
                        background: "#222",
                        color: "#ff00ff",
                        border: "none",
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
        <div
          style={{
            padding: "15px",
            borderTop: "1px solid #444",
            background: "#1e1e1e",
          }}
        >
          <button
            onClick={generateGCode}
            style={{
              width: "100%",
              padding: "10px",
              background: "#28a745",
              border: "none",
              color: "white",
              borderRadius: "4px",
              cursor: "pointer",
              fontWeight: "bold",
            }}
          >
            🚀 產出智慧 G71 程式
          </button>
          <textarea
            readOnly
            value={gcodeOutput}
            style={{
              width: "100%",
              height: "100px",
              marginTop: "10px",
              background: "#000",
              color: "#00ff00",
              fontFamily: "monospace",
              fontSize: "11px",
              padding: "8px",
            }}
          />
        </div>
      </div>
    </div>
  );
};

export default function App() {
  return <CncWorkspace />;
}

import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * 弹窗外壳（2026-12-20）：统一处理退场动画与 ESC 关闭。
 *
 * 为什么需要它：原来四个弹窗都是条件渲染 `{show && <div className="modal-mask">}`，
 * 点关闭时组件直接从 DOM 卸载，CSS 退场动画根本来不及播——关闭永远是硬切。
 * 这个壳把"关闭"拆成两步：先切 isClosing 播退场，动画结束再真正 onClose。
 *
 * 关于"可打断"：桌面端没有拖拽手势，Apple 意义上"跟手拖动、半途回弹"的
 * 可打断不适用。这里提供桌面端等价物——ESC 随时关闭 + 点遮罩关闭，
 * 且在退场动画期间再次触发不会重复卸载（isClosing 闸门）。
 */
export default function ModalShell({
  onClose,
  children,
  width,
}: {
  onClose: () => void;
  children: ReactNode;
  width?: number;
}) {
  const [closing, setClosing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dismiss = () => {
    if (closing) return; // 闸门：退场中重复触发不再排队
    setClosing(true);
    timer.current = setTimeout(onClose, 240); // 与 --dur-base 对齐
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (timer.current) clearTimeout(timer.current);
    };
    // dismiss 依赖 closing，closing 变化时重新绑定即可
  }, [closing]);

  return (
    <div
      className={`modal-mask${closing ? " is-closing" : ""}`}
      onClick={dismiss}
    >
      <div
        className={`modal${closing ? " is-closing" : ""}`}
        style={width ? { width } : undefined}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        {children}
      </div>
    </div>
  );
}

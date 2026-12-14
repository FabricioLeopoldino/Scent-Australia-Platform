import { liquidMetalFragmentShader, ShaderMount } from '@paper-design/shaders';
import { Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

export function LiquidMetalButton({ label = 'Get Started', onClick, viewMode = 'text', width }) {
  const [isHovered, setIsHovered] = useState(false);
  const [isPressed, setIsPressed] = useState(false);
  const [ripples, setRipples] = useState([]);
  const shaderRef = useRef(null);
  const shaderMount = useRef(null);
  const buttonRef = useRef(null);
  const rippleId = useRef(0);

  const dimensions = useMemo(() => {
    if (viewMode === 'icon') {
      return { width: 46, height: 46, innerWidth: 42, innerHeight: 42, shaderWidth: 46, shaderHeight: 46 };
    }
    const w = width || 142;
    return { width: w, height: 46, innerWidth: w - 4, innerHeight: 42, shaderWidth: w, shaderHeight: 46 };
  }, [viewMode, width]);

  useEffect(() => {
    const styleId = 'shader-canvas-style-exploded';
    if (!document.getElementById(styleId)) {
      const style = document.createElement('style');
      style.id = styleId;
      style.textContent = `
        .shader-container-exploded canvas {
          width: 100% !important;
          height: 100% !important;
          display: block !important;
          position: absolute !important;
          top: 0 !important;
          left: 0 !important;
          border-radius: 100px !important;
        }
        @keyframes ripple-animation {
          0% { transform: translate(-50%, -50%) scale(0); opacity: 0.6; }
          100% { transform: translate(-50%, -50%) scale(4); opacity: 0; }
        }
      `;
      document.head.appendChild(style);
    }

    if (shaderRef.current) {
      if (shaderMount.current?.destroy) shaderMount.current.destroy();
      // The metal shell is decoration. Without WebGL (hardware acceleration off,
      // GPU blocked) ShaderMount throws, and uncaught it blanked the whole Stock
      // Management page (14 Dec 2026). The button then keeps its plain shell.
      try {
        shaderMount.current = new ShaderMount(
          shaderRef.current,
          liquidMetalFragmentShader,
          { u_repetition: 4, u_softness: 0.5, u_shiftRed: 0.3, u_shiftBlue: 0.3,
            u_distortion: 0, u_contour: 0, u_angle: 45, u_scale: 8,
            u_shape: 1, u_offsetX: 0.1, u_offsetY: -0.1 },
          undefined,
          0.6,
        );
      } catch (e) {
        shaderMount.current = null;
        shaderRef.current.style.background = 'linear-gradient(180deg, #9ca3af 0%, #4b5563 100%)';
        console.warn('LiquidMetalButton: no WebGL, showing the plain button', e.message);
      }
    }

    return () => {
      if (shaderMount.current?.destroy) {
        shaderMount.current.destroy();
        shaderMount.current = null;
      }
    };
  }, []);

  const handleMouseEnter = () => {
    setIsHovered(true);
    shaderMount.current?.setSpeed?.(1);
  };

  const handleMouseLeave = () => {
    setIsHovered(false);
    setIsPressed(false);
    shaderMount.current?.setSpeed?.(0.6);
  };

  const handleClick = (e) => {
    if (shaderMount.current?.setSpeed) {
      shaderMount.current.setSpeed(2.4);
      setTimeout(() => {
        shaderMount.current?.setSpeed?.(isHovered ? 1 : 0.6);
      }, 300);
    }

    if (buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const ripple = { x: e.clientX - rect.left, y: e.clientY - rect.top, id: rippleId.current++ };
      setRipples(prev => [...prev, ripple]);
      setTimeout(() => setRipples(prev => prev.filter(r => r.id !== ripple.id)), 600);
    }

    onClick?.();
  };

  return (
    <div style={{ position: 'relative', display: 'inline-block' }}>
      <div style={{ perspective: '1000px', perspectiveOrigin: '50% 50%' }}>
        <div style={{
          position: 'relative',
          width: `${dimensions.width}px`,
          height: `${dimensions.height}px`,
          transformStyle: 'preserve-3d',
          transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
        }}>
          {/* Label layer */}
          <div style={{
            position: 'absolute', top: 0, left: 0,
            width: `${dimensions.width}px`, height: `${dimensions.height}px`,
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
            transformStyle: 'preserve-3d',
            transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
            transform: 'translateZ(20px)',
            zIndex: 30, pointerEvents: 'none',
          }}>
            {viewMode === 'icon' && (
              <Sparkles size={16} style={{
                color: '#888', filter: 'drop-shadow(0px 1px 2px rgba(0,0,0,0.5))',
                transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
              }} />
            )}
            {viewMode === 'text' && (
              <span style={{
                // #777 on the black face read at about 4:1, under the 4.5:1 a label
                // needs (walk-through, 6 Nov 2026); this light grey is about 13:1.
                fontSize: '13px', color: isHovered ? '#f5f5f5' : '#d4d4d4', fontWeight: 600,
                textShadow: '0px 1px 2px rgba(0,0,0,0.5)',
                fontFamily: 'Inter, sans-serif',
                letterSpacing: '0.02em',
                whiteSpace: 'nowrap',
                transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
              }}>
                {label}
              </span>
            )}
          </div>

          {/* Inner dark surface */}
          <div style={{
            position: 'absolute', top: 0, left: 0,
            width: `${dimensions.width}px`, height: `${dimensions.height}px`,
            transformStyle: 'preserve-3d',
            transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
            transform: `translateZ(10px) ${isPressed ? 'translateY(1px) scale(0.98)' : 'translateY(0) scale(1)'}`,
            zIndex: 20,
          }}>
            <div style={{
              width: `${dimensions.innerWidth}px`, height: `${dimensions.innerHeight}px`,
              margin: '2px', borderRadius: '100px',
              background: 'linear-gradient(180deg, #202020 0%, #000000 100%)',
              boxShadow: isPressed
                ? 'inset 0px 2px 4px rgba(0,0,0,0.4), inset 0px 1px 2px rgba(0,0,0,0.3)'
                : 'none',
              transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.15s ease',
            }} />
          </div>

          {/* Shader / metal shell */}
          <div style={{
            position: 'absolute', top: 0, left: 0,
            width: `${dimensions.width}px`, height: `${dimensions.height}px`,
            transformStyle: 'preserve-3d',
            transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
            transform: `translateZ(0px) ${isPressed ? 'translateY(1px) scale(0.98)' : 'translateY(0) scale(1)'}`,
            zIndex: 10,
          }}>
            <div style={{
              height: `${dimensions.height}px`, width: `${dimensions.width}px`,
              borderRadius: '100px',
              boxShadow: isPressed
                ? '0px 0px 0px 1px rgba(0,0,0,0.5), 0px 1px 2px 0px rgba(0,0,0,0.3)'
                : isHovered
                  ? '0px 0px 0px 1px rgba(0,0,0,0.4), 0px 12px 6px 0px rgba(0,0,0,0.05), 0px 8px 5px 0px rgba(0,0,0,0.1), 0px 4px 4px 0px rgba(0,0,0,0.15), 0px 1px 2px 0px rgba(0,0,0,0.2)'
                  : '0px 0px 0px 1px rgba(0,0,0,0.3), 0px 20px 12px 0px rgba(0,0,0,0.08), 0px 9px 9px 0px rgba(0,0,0,0.12), 0px 2px 5px 0px rgba(0,0,0,0.15)',
              transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.15s ease',
              background: 'rgb(0 0 0 / 0)',
            }}>
              <div
                ref={shaderRef}
                className="shader-container-exploded"
                style={{
                  borderRadius: '100px', overflow: 'hidden', position: 'relative',
                  width: `${dimensions.shaderWidth}px`,
                  height: `${dimensions.shaderHeight}px`,
                }}
              />
            </div>
          </div>

          {/* Click surface */}
          <button
            ref={buttonRef}
            onClick={handleClick}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onMouseDown={() => setIsPressed(true)}
            onMouseUp={() => setIsPressed(false)}
            style={{
              position: 'absolute', top: 0, left: 0,
              width: `${dimensions.width}px`, height: `${dimensions.height}px`,
              background: 'transparent', border: 'none', cursor: 'pointer',
              outline: 'none', zIndex: 40,
              transformStyle: 'preserve-3d',
              transform: 'translateZ(25px)',
              transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
              overflow: 'hidden', borderRadius: '100px',
            }}
            aria-label={label}
          >
            {ripples.map(ripple => (
              <span key={ripple.id} style={{
                position: 'absolute',
                left: `${ripple.x}px`, top: `${ripple.y}px`,
                width: '20px', height: '20px', borderRadius: '50%',
                background: 'radial-gradient(circle, rgba(255,255,255,0.4) 0%, rgba(255,255,255,0) 70%)',
                pointerEvents: 'none',
                animation: 'ripple-animation 0.6s ease-out',
              }} />
            ))}
          </button>
        </div>
      </div>
    </div>
  );
}

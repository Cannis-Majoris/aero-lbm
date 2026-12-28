# aero-lbm

Real-time 2D Lattice-Boltzmann (D2Q9 BGK) wind tunnel simulator built with zero frameworks, zero bundlers, and zero external dependencies. Designed as a crisp, offline-capable scientific instrument for desktop browsers and dual-core laptops.

**Live Demo:** [https://halifaabdourahmane93-wq.github.io/aero-lbm/](https://halifaabdourahmane93-wq.github.io/aero-lbm/)

## Features

- **D2Q9 BGK Solver**: Single-relaxation-time Lattice-Boltzmann engine using Structure-of-Arrays `Float64Array` ping-pong buffers with zero heap allocations inside the simulation hot loop.
- **High-Speed Canvas 2D Rendering**: Offscreen lattice `ImageData` backed by `Uint32Array` and precomputed 256-entry matte color lookup tables, blitted to a DPR-aware display canvas.
- **Four Visualization Modes**:
  - **Vorticity ($\omega$)**: Diverging matte ramp (`#EF5350` clockwise, `#121212` zero, `#26A69A` / `#EAEAEA` counter-clockwise) highlighting von Kármán vortex shedding.
  - **Velocity Magnitude ($|\vec{u}|$)**: Charcoal-to-amber-to-off-white ramp exposing stagnation zones, wakes, and Venturi jet acceleration.
  - **Relative Pressure ($\Delta p = \rho - \rho_0$)**: Suction vs. stagnation pressure distribution around airfoils and bluff bodies.
  - **Smoke Tracers**: 720 Lagrangian particles injected from 12 inlet rake nozzles and advected via bilinear velocity interpolation.
- **Obstacle Presets & Live CAD Brush**:
  - `Cylinder` (offset vertically by 1 cell to seed clean vortex shedding)
  - `NACA 2412` (cambered airfoil, adjustable AoA `-20°` to `+20°`)
  - `NACA 0012` (symmetric airfoil, adjustable AoA `-20°` to `+20°`)
  - `Flat Plate` (rotatable bluff body)
  - `Venturi Nozzle` (smooth raised-cosine converging-diverging channel)
  - Freehand **Draw** / **Erase** pointer brush (mouse & touch; right-click quick-erase)
- **Live Aerodynamic Telemetry**: Real-time oscilloscope plotting lift coefficient $C_L(t)$ and drag coefficient $C_D(t)$ alongside $Re$, $\tau$, step counter, FPS, and an interactive cursor probe.
- **Switchable Lattice Resolution**: `240x100` (default) or `320x130`.
- **Numerical Safety Guards**: Strict relaxation time floor ($\tau \ge 0.535 > 0.53$), density/velocity bounds check, and automatic clean reset if divergence or `NaN` is ever detected.

## Architecture

```text
aero-lbm/
├── index.html                  # Full-screen instrument layout + inline SVG favicon
├── style.css                   # Matte neutral theme (#0B0B0B / #121212 / #1A1A1A)
├── package.json                # Minimal zero-dependency ESM manifest for node --test
├── src/
│   ├── physics/
│   │   ├── lbmSolver.js        # D2Q9 BGK engine, Zou-He inlet, momentum exchange
│   │   └── geometries.js       # Cylinder, NACA 4-digit, flat plate, Venturi, brush
│   ├── ui/
│   │   ├── tunnelCanvas.js     # Uint32Array field renderer, smoke tracers, probe
│   │   └── telemetryCanvas.js  # Real-time Cl(t) / Cd(t) oscilloscope
│   └── main.js                 # App orchestrator and decoupled rAF loop
└── tests/
    └── lbmSolver.test.js       # Mass conservation, equilibrium, stability, presets
```

## Governing Equations

### D2Q9 Discrete Boltzmann Equation (BGK)

The distribution functions $f_i(\mathbf{x}, t)$ evolve along nine discrete lattice velocities $\mathbf{c}_i$ ($i = 0, \dots, 8$) with weights $w_0 = 4/9$, $w_{1..4} = 1/9$, $w_{5..8} = 1/36$:

$$f_i(\mathbf{x} + \mathbf{c}_i, t + 1) = f_i(\mathbf{x}, t) - \frac{1}{\tau}\left[f_i(\mathbf{x}, t) - f_i^{\text{eq}}(\rho, \mathbf{u})\right]$$

$$f_i^{\text{eq}}(\rho, \mathbf{u}) = w_i \rho \left(1 + 3(\mathbf{c}_i \cdot \mathbf{u}) + \frac{9}{2}(\mathbf{c}_i \cdot \mathbf{u})^2 - \frac{3}{2}\mathbf{u} \cdot \mathbf{u}\right)$$

Macroscopic density, velocity, kinematic viscosity, and Reynolds number are given by:

$$\rho = \sum_{i=0}^{8} f_i, \qquad \mathbf{u} = \frac{1}{\rho}\sum_{i=0}^{8} f_i \mathbf{c}_i, \qquad \nu = c_s^2\left(\tau - \frac{1}{2}\right) = \frac{\tau - 0.5}{3}, \qquad Re = \frac{u_0 L}{\nu}$$

To maintain BGK numerical stability, the solver clamps $\tau \ge 0.535$ ($\nu \ge 0.01167$) and $u_0 \le 0.14$.

### Boundary Conditions

- **West Inlet ($x = 0$)**: Zou-He constant-velocity condition imposing $(u_x, u_y) = (u_0, 0)$:
  $$\rho_w = \frac{f_0 + f_2 + f_4 + 2(f_3 + f_6 + f_7)}{1 - u_0}$$
- **East Outlet ($x = N_x - 1$)**: Zero-gradient open extrapolation copying incoming populations $(f_3, f_6, f_7)$ from $x = N_x - 2$.
- **Top & Bottom Walls ($y = 0, N_y - 1$)**: Free-slip specular reflection to minimize artificial channel blockage.
- **Solid Obstacles**: Halfway bounce-back reversing post-collision populations across fluid-solid links.

### Force Coefficients & Vorticity

Drag $F_D$ and lift $F_L$ are computed via momentum exchange over all fluid-to-solid boundary links (with a 2-step average to remove odd-even bounce-back parity noise):

$$\mathbf{F} = \sum_{\text{links}} 2\, c_i\, f_i^*(\mathbf{x}_f, t), \qquad C_D = \frac{F_D}{\frac{1}{2}\rho_0 u_0^2 L}, \qquad C_L = \frac{F_L}{\frac{1}{2}\rho_0 u_0^2 L}$$

Fluid vorticity in standard mathematical coordinates ($y$ upward) is evaluated via central finite differences:

$$\omega = \frac{\partial u_y}{\partial x} - \frac{\partial u_x}{\partial y}$$

## Observable Phenomena

1. **von Kármán Vortex Street**: At default settings (`Cylinder`, $u_0 = 0.10$, $\nu = 0.013$, $Re \approx 154$), alternating clockwise and counter-clockwise vortices shed periodically behind the cylinder with oscillating $C_L(t)$ and elevated $C_D(t)$.
2. **Airfoil Lift & Camber**: Compare `NACA 2412` vs `NACA 0012` at $0^\circ$ and sweep the angle of attack from $-20^\circ$ to $+20^\circ$ to observe positive lift, stagnation pressure shifting under the leading edge, and flow separation at high AoA.
3. **Venturi Effect**: Select `VENTURI` and switch to **Velocity** and **Pressure** modes to observe throat jet acceleration paired with a sharp static pressure drop.

## Controls & Keyboard Shortcuts

- `Space`: Run / Pause simulation
- `S`: Advance one single lattice step (pauses if running)
- `R`: Reset flow field for the active obstacle preset
- **Right-click drag**: Quick-erase obstacle cells regardless of selected tool

## Local Usage & Testing

Run directly offline with any static HTTP server (zero build step required):

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080/`.

Run the unit test suite with Node.js (v20+):

```bash
node --test tests/lbmSolver.test.js
```

## License

MIT License — see [LICENSE](LICENSE).

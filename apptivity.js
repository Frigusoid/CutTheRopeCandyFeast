/*
 * Candy Feast — Apptivity three-contact input.
 *
 * The downloaded TurboWarp game stays intact. This adapter replaces its
 * single-pointer drag with the real Apptivity-style figure: exactly three
 * simultaneous touches form a centroid that is forwarded to the project's
 * existing Scratch mouse device. The game's own popup, tutorial, zone,
 * spider, candy, score and game-over scripts are then used unchanged.
 */
(() => {
    "use strict";

    const REQUIRED_TOUCHES = 3;
    const GRAB_FRAMES = 2;
    const READY_FALLBACK_MS = 15000;
    const AVATAR_GHOST = 100;
    const MIN_TRIANGLE_AREA = 180;
    const MIN_TRIANGLE_SIDE = 24;

    document.documentElement.classList.add("apptivity-page");

    const ui = document.createElement("div");
    ui.id = "apptivity-ui";
    ui.dataset.count = "0";
    ui.innerHTML = `
        <canvas id="apptivity-marks" aria-hidden="true"></canvas>
        <div class="apptivity-hud" role="status" aria-live="polite">
            <span class="apptivity-hud-mark" aria-hidden="true">
                <svg viewBox="0 0 40 40" focusable="false">
                    <path d="M20 5 36 34H4Z" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/>
                    <circle cx="20" cy="7" r="4.5" fill="currentColor"/>
                    <circle cx="5" cy="33" r="4.5" fill="currentColor"/>
                    <circle cx="35" cy="33" r="4.5" fill="currentColor"/>
                </svg>
            </span>
            <span class="apptivity-hud-copy">
                <span class="apptivity-hud-kicker">Apptivity · Candy Feast</span>
                <span class="apptivity-hud-text" id="apptivity-status">Поставьте фигурку на экран</span>
            </span>
            <span class="apptivity-hud-count" id="apptivity-count">0/3</span>
        </div>
    `;
    document.body.append(ui);

    const marks = ui.querySelector("#apptivity-marks");
    const context = marks.getContext("2d");
    const statusText = ui.querySelector("#apptivity-status");
    const countText = ui.querySelector("#apptivity-count");

    let ready = false;
    let dragActive = false;
    let grabPhase = "idle";
    let grabGeneration = 0;
    let mouseIsDown = false;
    let desiredPoint = { x: 0.5, y: 0.5 };
    let activePoints = [];
    let figureVertices = [];
    let extraPoints = [];
    let selectedTouchIds = [];
    let figureReason = "partial";
    let bootStartedAt = 0;
    let gameStarting = false;
    let gameStarted = false;
    let autoStartTimer = 0;
    let tutorialWatch = 0;
    let lastStatusKey = "";

    const getVm = () => (typeof window.vm !== "undefined" ? window.vm : null);
    const getRuntime = () => getVm()?.runtime ?? null;
    const getCanvas = () => {
        // Pick the largest on-screen stage canvas. Some WebKit/TurboWarp builds
        // keep zero-sized helper canvases in #app; mapping touches against one
        // of those would leave the figure stuck even with three valid touches.
        let best = null;
        let bestArea = 0;
        for (const candidate of document.querySelectorAll("#app canvas")) {
            const rect = candidate.getBoundingClientRect();
            const area = rect.width * rect.height;
            if (area > bestArea) {
                best = candidate;
                bestArea = area;
            }
        }
        return best;
    };
    const getOmNomTargets = () => {
        const runtime = getRuntime();
        return runtime ? runtime.targets.filter((target) => target.sprite?.name === "apptivity_omnom") : [];
    };

    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const nextFrame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));

    /**
     * The physical figure is on the glass, so the digital mascot must not
     * appear underneath it. Ghost 100 (not visible=false) keeps the sprite's
     * costume outline active for Scratch's touching tests, so popup/tutorial
     * zones, candy eating, replay and exit keep working.
     */
    function hideDigitalOmNom() {
        for (const target of getOmNomTargets()) {
            if (target.effects?.ghost !== AVATAR_GHOST) {
                target.setEffect("ghost", AVATAR_GHOST);
            }
        }
    }

    function postMouse(data) {
        const engine = getVm();
        if (!engine) return;
        window.__apptivityInternalMousePost = true;
        try {
            engine.postIOData("mouse", data);
        } finally {
            window.__apptivityInternalMousePost = false;
        }
    }

    /**
     * TurboWarp listens for pointer/touch events on window and writes their
     * coordinates into its mouse device. Those native one-finger updates run
     * after our overlay handler and would overwrite the triangle centroid with
     * a single contact point. Ignore all mouse posts except the centroid posts
     * made by this script; all other Scratch VM input remains untouched.
     */
    function installMouseGuard() {
        const engine = getVm();
        if (!engine || engine.__apptivityMouseGuard) return;
        const originalPostIOData = engine.postIOData.bind(engine);
        engine.postIOData = (device, data) => {
            if (device === "mouse" && !window.__apptivityInternalMousePost) return;
            return originalPostIOData(device, data);
        };
        engine.__apptivityMouseGuard = true;
    }

    function postMouseAtStagePoint(stageX, stageY, isDown) {
        const runtime = getRuntime();
        const canvas = getCanvas();
        if (!runtime || !canvas) return;
        const x = (stageX / runtime.stageWidth + 0.5) * canvas.width;
        const y = (0.5 - stageY / runtime.stageHeight) * canvas.height;
        mouseIsDown = isDown;
        postMouse({
            x,
            y,
            canvasWidth: canvas.width,
            canvasHeight: canvas.height,
            isDown,
            wasDragged: true,
        });
    }

    function postMouseAtNormalized(point, isDown) {
        const canvas = getCanvas();
        if (!canvas) return;
        mouseIsDown = isDown;
        postMouse({
            x: clamp(point.x, 0, 1) * canvas.width,
            y: clamp(point.y, 0, 1) * canvas.height,
            canvasWidth: canvas.width,
            canvasHeight: canvas.height,
            isDown,
            wasDragged: true,
        });
    }

    async function beginGrab() {
        const generation = ++grabGeneration;
        const omNom = getOmNomTargets()[0];
        if (!omNom || !getRuntime()) {
            grabPhase = "idle";
            dragActive = false;
            return;
        }

        grabPhase = "pulse";
        postMouseAtStagePoint(omNom.x, omNom.y, false);
        await nextFrame();
        if (!dragActive || generation !== grabGeneration) {
            if (generation === grabGeneration) grabPhase = "idle";
            return;
        }

        // Same grab as the project's original controller: press on Om Nom,
        // then let its untouched forever-loop follow the mouse pointer.
        postMouseAtStagePoint(omNom.x, omNom.y, true);
        for (let frame = 0; frame < GRAB_FRAMES; frame += 1) {
            await nextFrame();
            if (!dragActive || generation !== grabGeneration) {
                if (generation === grabGeneration) grabPhase = "idle";
                return;
            }
        }

        grabPhase = "drag";
        postMouseAtNormalized(desiredPoint, true);
    }

    function leadFigure(normalizedPoint) {
        desiredPoint = {
            x: clamp(normalizedPoint.x, 0, 1),
            y: clamp(normalizedPoint.y, 0, 1),
        };

        if (!dragActive) {
            dragActive = true;
            beginGrab().catch(() => {
                dragActive = false;
                grabPhase = "idle";
            });
            return;
        }

        if (grabPhase === "drag") {
            postMouseAtNormalized(desiredPoint, true);
        }
    }

    function releaseMouse() {
        grabGeneration += 1;
        dragActive = false;
        grabPhase = "idle";
        if (mouseIsDown) {
            postMouseAtNormalized(desiredPoint, false);
        }
    }

    function clearAutoStart() {
        if (autoStartTimer) {
            window.clearTimeout(autoStartTimer);
            autoStartTimer = 0;
        }
    }

    function scheduleAutoStart() {
        if (!ready || gameStarting || gameStarted || autoStartTimer) return;
        autoStartTimer = window.setTimeout(() => {
            autoStartTimer = 0;
            if (!ready || gameStarting || gameStarted || figureVertices.length !== REQUIRED_TOUCHES) return;
            startRound();
        }, 520);
    }

    function startRound() {
        const runtime = getRuntime();
        if (!runtime || gameStarting || gameStarted) return;
        gameStarting = true;
        clearAutoStart();
        refreshHud();

        const broadcast = (name) =>
            runtime.startHats("event_whenbroadcastreceived", { BROADCAST_OPTION: name });
        // These are the project's own broadcasts. Closing the popup and the
        // tutorial saves the player from having to hold the physical figure
        // still inside decorative start circles. The game then starts exactly
        // as it normally would.
        broadcast("closepop");
        broadcast("startgame");

        const startedAt = performance.now();
        window.clearInterval(tutorialWatch);
        tutorialWatch = window.setInterval(() => {
            const tutorial = runtime.getSpriteTargetByName("ingame//apptivity_tutorial");
            if ((!tutorial || !tutorial.visible) && performance.now() - startedAt < 5000) return;
            window.clearInterval(tutorialWatch);
            tutorialWatch = 0;
            broadcast("closepop");
            broadcast("closetut");
            gameStarting = false;
            gameStarted = true;
            refreshHud();
        }, 50);
    }

    function triangleArea(a, b, c) {
        return Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2;
    }

    function isValidTriangle(points) {
        if (points.length !== REQUIRED_TOUCHES) return false;
        const area = triangleArea(points[0], points[1], points[2]);
        if (area < MIN_TRIANGLE_AREA) return false;
        const shortest = Math.min(
            Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y),
            Math.hypot(points[1].x - points[2].x, points[1].y - points[2].y),
            Math.hypot(points[2].x - points[0].x, points[2].y - points[0].y)
        );
        return shortest >= MIN_TRIANGLE_SIDE;
    }

    function isInsideOrOnTriangle(point, a, b, c) {
        const total = triangleArea(a, b, c);
        if (total <= 0) return false;
        const parts =
            triangleArea(point, a, b) +
            triangleArea(point, b, c) +
            triangleArea(point, c, a);
        return parts <= total + 0.5;
    }

    /**
     * Keep the three contacts that were already recognised as the figure.
     * If a palm or another finger adds an extra touch outside that triangle,
     * it is ignored. An extra touch inside the triangle is still an error;
     * lifting the stray touch resumes the same three contacts immediately.
     */
    function chooseFigure(points) {
        if (points.length < REQUIRED_TOUCHES) {
            selectedTouchIds = [];
            return { vertices: [], extras: [], reason: "partial" };
        }

        if (selectedTouchIds.length === REQUIRED_TOUCHES) {
            const selected = selectedTouchIds.map((id) => points.find((point) => point.id === id));
            if (selected.every(Boolean)) {
                if (!isValidTriangle(selected)) {
                    return { vertices: [], extras: points.filter((point) => !selected.includes(point)), reason: "not-triangle" };
                }
                const extras = points.filter((point) => !selectedTouchIds.includes(point.id));
                if (extras.some((point) => isInsideOrOnTriangle(point, selected[0], selected[1], selected[2]))) {
                    return { vertices: [], extras, reason: "extra-inside" };
                }
                return { vertices: selected, extras, reason: "ok" };
            }
            // One of the figure's three contacts was lifted. Forget the old
            // selection so a fresh three-touch placement can be recognised.
            selectedTouchIds = [];
        }

        if (points.length === REQUIRED_TOUCHES) {
            if (!isValidTriangle(points)) {
                return { vertices: [], extras: [], reason: "not-triangle" };
            }
            selectedTouchIds = points.map((point) => point.id);
            return { vertices: points.slice(), extras: [], reason: "ok" };
        }

        // Four or more simultaneous touches without a previously recognised
        // triangle are ambiguous: several triplets would be geometrically
        // possible. Place the three figure contacts first, then extras pass.
        return { vertices: [], extras: [], reason: "ambiguous" };
    }

    function refreshHud() {
        const rawCount = activePoints.length;
        const accepted = figureVertices.length === REQUIRED_TOUCHES;
        ui.dataset.started = String(gameStarted);
        ui.dataset.starting = String(gameStarting);
        let text = "Поставьте фигурку на экран";
        let badge = `${rawCount}/${REQUIRED_TOUCHES}`;
        let tone = String(rawCount);

        if (rawCount === 0) {
            text = "Поставьте фигурку на экран";
            tone = "0";
            badge = "0/3";
        } else if (accepted) {
            text = gameStarting
                ? "Фигурка распознана · запускаем Candy Feast…"
                : gameStarted
                  ? "Фигурка распознана · ведите её по полю"
                  : "Фигурка распознана · удерживайте три точки…";
            badge = extraPoints.length ? `3/3 +${extraPoints.length}` : "3/3";
            tone = "3";
        } else if (rawCount === 1) {
            text = "Ещё 2 касания…";
            tone = "1";
        } else if (rawCount === 2) {
            text = "Ещё 1 касание…";
            tone = "2";
        } else if (rawCount === REQUIRED_TOUCHES) {
            text = "Три касания должны образовать треугольник";
            tone = "not-triangle";
        } else {
            text =
                figureReason === "extra-inside"
                    ? "Лишнее касание внутри треугольника — уберите его"
                    : "Уберите лишние касания: нужны 3 точки фигурки";
            tone = "too-many";
        }

        const key = `${rawCount}|${accepted}|${extraPoints.length}|${gameStarting}|${gameStarted}|${text}`;
        if (key === lastStatusKey) return;
        lastStatusKey = key;
        ui.dataset.count = tone;
        ui.dataset.extra = String(accepted ? extraPoints.length : 0);
        statusText.textContent = text;
        countText.textContent = badge;
    }

    function readTouchPoints(touches) {
        return Array.from(touches).map((touch) => ({
            id: touch.identifier,
            x: touch.clientX,
            y: touch.clientY,
        }));
    }

    function handleTouches(touches) {
        activePoints = readTouchPoints(touches);
        const figure = chooseFigure(activePoints);
        figureVertices = figure.vertices;
        extraPoints = figure.extras;
        figureReason = figure.reason;
        refreshHud();
        resizeMarks();
        drawMarks();

        if (figureVertices.length !== REQUIRED_TOUCHES) {
            clearAutoStart();
            releaseMouse();
            return;
        }

        const canvas = getCanvas();
        if (!canvas) {
            releaseMouse();
            return;
        }
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
            releaseMouse();
            return;
        }

        const centroidX = (figureVertices[0].x + figureVertices[1].x + figureVertices[2].x) / 3;
        const centroidY = (figureVertices[0].y + figureVertices[1].y + figureVertices[2].y) / 3;
        leadFigure({
            x: (centroidX - rect.left) / rect.width,
            y: (centroidY - rect.top) / rect.height,
        });
        scheduleAutoStart();
    }

    function onTouchStart(event) {
        event.preventDefault();
        if (!ready) return;
        handleTouches(event.touches);
    }

    function onTouchMove(event) {
        event.preventDefault();
        if (!ready) return;
        handleTouches(event.touches);
    }

    function onTouchEnd(event) {
        event.preventDefault();
        if (!ready) return;
        handleTouches(event.touches);
    }

    function onTouchCancel(event) {
        event.preventDefault();
        if (!ready) return;
        handleTouches(event.touches);
    }

    function releaseOnBlur() {
        if (!ready) return;
        activePoints = [];
        figureVertices = [];
        extraPoints = [];
        selectedTouchIds = [];
        figureReason = "partial";
        clearAutoStart();
        refreshHud();
        releaseMouse();
        drawMarks();
    }

    ui.addEventListener("touchstart", onTouchStart, { passive: false });
    ui.addEventListener("touchmove", onTouchMove, { passive: false });
    ui.addEventListener("touchend", onTouchEnd, { passive: false });
    ui.addEventListener("touchcancel", onTouchCancel, { passive: false });
    window.addEventListener("blur", releaseOnBlur);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) releaseOnBlur();
    });
    window.addEventListener("resize", () => {
        resizeMarks();
        drawMarks();
    });

    function resizeMarks() {
        if (!context) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const width = Math.max(1, Math.round(window.innerWidth * dpr));
        const height = Math.max(1, Math.round(window.innerHeight * dpr));
        if (marks.width !== width || marks.height !== height) {
            marks.width = width;
            marks.height = height;
        }
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function drawMarks() {
        if (!context) return;
        const width = window.innerWidth;
        const height = window.innerHeight;
        context.clearRect(0, 0, width, height);
        if (activePoints.length === 0) return;

        const accepted = figureVertices.length === REQUIRED_TOUCHES;
        const rawCount = activePoints.length;
        const main = accepted ? "#a8ed72" : rawCount >= REQUIRED_TOUCHES ? "#ff9b80" : "#ffd05c";
        const alpha = accepted ? 0.86 : 0.74;

        if (accepted) {
            const [a, b, c] = figureVertices;
            context.save();
            context.globalAlpha = alpha;
            context.beginPath();
            context.moveTo(a.x, a.y);
            context.lineTo(b.x, b.y);
            context.lineTo(c.x, c.y);
            context.closePath();
            context.fillStyle = "rgba(168, 237, 114, 0.11)";
            context.fill();
            context.lineWidth = 3;
            context.lineJoin = "round";
            context.strokeStyle = main;
            context.stroke();

            const cx = (a.x + b.x + c.x) / 3;
            const cy = (a.y + b.y + c.y) / 3;
            context.beginPath();
            context.arc(cx, cy, 11, 0, Math.PI * 2);
            context.fillStyle = main;
            context.fill();
            context.lineWidth = 2.5;
            context.strokeStyle = "rgba(16, 28, 15, 0.72)";
            context.stroke();
            context.restore();
        }

        const drawContact = (point, label, color, contactAlpha) => {
            context.save();
            context.globalAlpha = contactAlpha;
            context.beginPath();
            context.arc(point.x, point.y, 17, 0, Math.PI * 2);
            context.fillStyle = color;
            context.fill();
            context.lineWidth = 3;
            context.strokeStyle = "rgba(16, 28, 15, 0.76)";
            context.stroke();
            context.beginPath();
            context.arc(point.x, point.y, 24, 0, Math.PI * 2);
            context.lineWidth = 1.5;
            context.strokeStyle = color;
            context.stroke();
            context.font = '700 13px "Segoe UI", sans-serif';
            context.textAlign = "center";
            context.textBaseline = "middle";
            context.fillStyle = label === "×" ? color : "#182414";
            context.fillText(label, point.x, point.y + 0.5);
            context.restore();
        };

        if (accepted) {
            figureVertices.forEach((point, index) => drawContact(point, String(index + 1), main, alpha));
            // Extras outside the figure's triangle are passed through.
            for (const point of extraPoints) drawContact(point, "×", "rgba(235, 242, 236, 0.72)", 0.72);
        } else {
            activePoints.forEach((point, index) => drawContact(point, String(index + 1), main, alpha));
        }
    }

    function waitForReady() {
        const runtime = getRuntime();
        if (!runtime) return;
        installMouseGuard();
        if (!getCanvas()) return;
        const omNomTargets = getOmNomTargets();
        if (omNomTargets.length === 0) return;

        hideDigitalOmNom();
        const zeptoIntro = runtime.getSpriteTargetByName("menu//zepto");
        const popupTarget = runtime.getSpriteTargetByName("popup//popup");
        if (!bootStartedAt) bootStartedAt = performance.now();
        const introFinished = Boolean(
            zeptoIntro && zeptoIntro.visible === false && popupTarget && popupTarget.visible
        );
        if (!introFinished && performance.now() - bootStartedAt < READY_FALLBACK_MS) return;

        ready = true;
        hideDigitalOmNom();
        ui.classList.add("is-ready");
        refreshHud();
        resizeMarks();
        drawMarks();
    }

    // Poll for the VM created by TurboWarp's bootstrap. Once the project is
    // present, keep the avatar transparent in case the game changes sprites.
    window.setInterval(() => {
        if (!ready) waitForReady();
        else hideDigitalOmNom();
    }, 100);
})();

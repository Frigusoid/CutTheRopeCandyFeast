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
    let bootStartedAt = 0;
    let lastStatusKey = "";

    const getVm = () => (typeof window.vm !== "undefined" ? window.vm : null);
    const getRuntime = () => getVm()?.runtime ?? null;
    const getCanvas = () => document.querySelector("#app canvas") || document.querySelector("canvas");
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

    function postMouseAtStagePoint(stageX, stageY, isDown) {
        const runtime = getRuntime();
        const canvas = getCanvas();
        if (!runtime || !canvas) return;
        const x = (stageX / runtime.stageWidth + 0.5) * canvas.width;
        const y = (0.5 - stageY / runtime.stageHeight) * canvas.height;
        mouseIsDown = isDown;
        window.vm.postIOData("mouse", {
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
        window.vm.postIOData("mouse", {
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

    function setHud(count) {
        const tooMany = count > REQUIRED_TOUCHES;
        let text = "Поставьте фигурку на экран";
        if (count === 1) text = "Ещё 2 касания…";
        else if (count === 2) text = "Ещё 1 касание…";
        else if (count === REQUIRED_TOUCHES) text = "Фигурка распознана · ведите её по полю";
        else if (tooMany) text = "Слишком много касаний · нужно ровно 3";

        const key = `${count}|${text}`;
        if (key === lastStatusKey) return;
        lastStatusKey = key;
        ui.dataset.count = tooMany ? "too-many" : String(count);
        statusText.textContent = text;
        countText.textContent = `${count}/${REQUIRED_TOUCHES}`;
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
        setHud(activePoints.length);
        resizeMarks();
        drawMarks();

        if (activePoints.length !== REQUIRED_TOUCHES) {
            releaseMouse();
            return;
        }

        const canvas = getCanvas();
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        const centroidX = (activePoints[0].x + activePoints[1].x + activePoints[2].x) / 3;
        const centroidY = (activePoints[0].y + activePoints[1].y + activePoints[2].y) / 3;
        leadFigure({
            x: (centroidX - rect.left) / rect.width,
            y: (centroidY - rect.top) / rect.height,
        });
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
        setHud(0);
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

        const accepted = activePoints.length === REQUIRED_TOUCHES;
        const tooMany = activePoints.length > REQUIRED_TOUCHES;
        const main = accepted ? "#a8ed72" : tooMany ? "#ff9b80" : "#ffd05c";
        const alpha = accepted ? 0.86 : 0.74;

        if (accepted) {
            const [a, b, c] = activePoints;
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

        activePoints.forEach((point, index) => {
            context.save();
            context.globalAlpha = alpha;
            context.beginPath();
            context.arc(point.x, point.y, 17, 0, Math.PI * 2);
            context.fillStyle = main;
            context.fill();
            context.lineWidth = 3;
            context.strokeStyle = "rgba(16, 28, 15, 0.76)";
            context.stroke();
            context.beginPath();
            context.arc(point.x, point.y, 24, 0, Math.PI * 2);
            context.lineWidth = 1.5;
            context.strokeStyle = main;
            context.stroke();
            context.font = '700 13px "Segoe UI", sans-serif';
            context.textAlign = "center";
            context.textBaseline = "middle";
            context.fillStyle = "#182414";
            context.fillText(String(index + 1), point.x, point.y + 0.5);
            context.restore();
        });
    }

    function waitForReady() {
        const runtime = getRuntime();
        if (!runtime || !getCanvas()) return;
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
        setHud(0);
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

/**
 * Star Animation.
 *
 * Twinkling starfield, originally a TS port of the Webflow cloneable script.
 *
 * Every [dd-animation="background"] container is filled with clones of the
 * [dd-animation="star"] template. Optional container attributes:
 *  - dd-star-count:   maximum number of stars (default 300).
 *  - dd-star-density: stars per 10,000px² of container area (default ≈ 2.6,
 *                     i.e. 300 stars in a 1440 × 800 container).
 *
 * Performance notes (iOS Safari):
 *  - Stars are only rebuilt when a container's width changes. Height-only
 *    changes (e.g. the iOS address bar / toolbar showing and hiding while
 *    scrolling) never tear the starfield down.
 *  - Resize handling is debounced.
 *  - Each container's timelines are paused while it is offscreen or the page
 *    is hidden, and resume from their current progress.
 *  - Star count scales with container area, capped by dd-star-count.
 *  - prefers-reduced-motion renders a static starfield.
 *
 * @author <cabal@digerati.design>
 */

// GSAP 1.20.2 globals (loaded via <script>, not imported)
declare const TweenLite: any, TimelineMax: any, RoughEase: any, Linear: any;

type Star = {
    element: HTMLElement;
    timeline: any | null;
};

type StarField = {
    container: HTMLElement;
    stars: Star[];
    maxCount: number;
    /** Stars per px². */
    density: number;
    /** Container width the stars were distributed across. */
    width: number;
    /** Container height the stars were distributed across. */
    coveredHeight: number;
    inView: boolean;
};

/** Destroy function of the running instance, used to prevent duplicate initialisation. */
let destroyActiveInstance: (() => void) | null = null;

export const starAnimation = (): (() => void) | undefined => {
    if (destroyActiveInstance) {
        return destroyActiveInstance;
    }

    const baseStar = document.querySelector<HTMLElement>('[dd-animation="star"]');
    if (!baseStar) {
        return;
    }

    const appearMin = 0.3,
        appearMax = 0.8,
        delayMin = 2,
        delayMax = 6,
        durationMin = 0.3,
        durationMax = 1,
        numEases = 50,
        // Twinkle cycles (2 tweens each) per star timeline. Was 50 (100 tweens per star).
        // 8 cycles ≈ 47s each way (≈ 94s per yoyo loop) and every star starts at a random
        // point, so the repeat is not perceptible across the field.
        cyclesPerStar = 8,
        defaultMaxStars = 300,
        // Default density: 300 stars across a 1440 × 800 container.
        defaultDensity = 300 / (1440 * 800),
        // Fraction of stars rendered when prefers-reduced-motion is set (static field).
        staticStarRatio = 0.3,
        resizeDebounceMs = 250,
        // Start/stop animating a container this far before/after it enters/leaves the viewport.
        viewportMargin = '200px 0px',
        // Rebuild (rather than extend) when height-only growth exceeds this ratio
        // and the star cap prevents filling the new area.
        rebuildGrowthRatio = 0.25,
        // Rebuild when a container shrinks below this ratio of its covered height.
        rebuildShrinkRatio = 0.5,
        // GSAP 1.x default: 3D transform while tweening, 2D when idle. Kept as-is to
        // preserve existing rendering; set to false to test with no layer promotion.
        force3D: boolean | 'auto' = 'auto';

    const random = (min: number, max?: number): number => {
        if (max == null) {
            max = min;
            min = 0;
        }
        if (min > max) {
            const tmp = min;
            min = max;
            max = tmp;
        }
        return min + (max - min) * Math.random();
    };

    // Prebuild eases
    const eases: any[] = [];
    try {
        for (let i = 0; i < numEases; i++) {
            const ease = new RoughEase({
                template: Linear.easeNone,
                strength: random(1, 3),
                points: Math.floor(random(50, 200)),
                taper: 'both',
                randomize: true,
                clamp: true,
            });
            eases.push(ease);
        }
    } catch {
        // If RoughEase creation fails, bail out silently in production
        return;
    }

    const fields = new Map<Element, StarField>();
    const motionQuery = window.matchMedia
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    let reducedMotion = !!motionQuery?.matches;
    let intersectionObserver: IntersectionObserver | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let resizeTimer: number | undefined;

    // Template is removed after the first build; remember where to restore it on destroy.
    const templateParent = baseStar.parentNode;
    const templateNextSibling = baseStar.nextSibling;

    // --- STAR CREATION ---

    const createStar = (
        container: HTMLElement,
        width: number,
        yStart: number,
        yEnd: number
    ): Star => {
        const element = baseStar.cloneNode(true) as HTMLElement;
        container.appendChild(element);

        TweenLite.set(element, {
            rotation: random(360),
            xPercent: -50,
            yPercent: -50,
            scale: 0,
            x: random(width),
            y: random(yStart, yEnd),
            force3D,
        });

        if (reducedMotion) {
            TweenLite.set(element, {
                autoAlpha: random(0.7, 1),
                scale: random(0.15, 0.4),
                force3D,
            });
            return { element, timeline: null };
        }

        // Created paused; the field's play state decides whether it runs.
        const timeline = new TimelineMax({ repeat: -1, yoyo: true, paused: true });

        for (let i = 0; i < cyclesPerStar; i++) {
            const ease1 = eases[Math.floor(random(numEases))];
            const ease2 = eases[Math.floor(random(numEases))];

            const alpha = random(0.7, 1);
            const scale = random(0.15, 0.4);

            const appear = '+=' + random(appearMin, appearMax);
            const delay = '+=' + random(delayMin, delayMax);
            const duration1 = random(durationMin, durationMax);
            const duration2 = random(durationMin, durationMax);

            timeline
                .to(element, duration1, { autoAlpha: alpha, scale, ease: ease1, force3D }, delay)
                .to(element, duration2, { autoAlpha: 0, scale: 0, ease: ease2, force3D }, appear);
        }

        timeline.progress(random(1));

        return { element, timeline };
    };

    // --- FIELD MANAGEMENT ---

    const starRatio = () => (reducedMotion ? staticStarRatio : 1);

    const capacity = (field: StarField) => Math.round(field.maxCount * starRatio());

    const starsForArea = (field: StarField, area: number) =>
        Math.round(area * field.density * starRatio());

    const shouldPlay = (field: StarField) => !reducedMotion && field.inView && !document.hidden;

    const applyPlayState = (field: StarField) => {
        const paused = !shouldPlay(field);
        field.stars.forEach((star) => star.timeline?.paused(paused));
    };

    const populate = (field: StarField, yStart: number, yEnd: number, count: number) => {
        for (let i = 0; i < count; i++) {
            field.stars.push(createStar(field.container, field.width, yStart, yEnd));
        }
    };

    const clearField = (field: StarField) => {
        field.stars.forEach((star) => {
            star.timeline?.kill();
            star.element.remove();
        });
        field.stars = [];
    };

    const buildField = (field: StarField) => {
        clearField(field);

        const width = field.container.offsetWidth;
        const height = field.container.offsetHeight;
        field.width = width;
        field.coveredHeight = height;

        populate(field, 0, height, Math.min(capacity(field), starsForArea(field, width * height)));
        applyPlayState(field);
    };

    /**
     * Height-only growth: add stars to the newly exposed strip without touching
     * existing stars or timelines.
     */
    const extendField = (field: StarField, height: number) => {
        const growth = height - field.coveredHeight;
        const needed = starsForArea(field, field.width * growth);
        const available = Math.max(0, capacity(field) - field.stars.length);

        if (needed > available && growth / field.coveredHeight > rebuildGrowthRatio) {
            buildField(field);
            return;
        }

        populate(field, field.coveredHeight, height, Math.min(needed, available));
        field.coveredHeight = height;
        applyPlayState(field);
    };

    /**
     * Rebuild only on meaningful dimension changes. Coverage height only ever
     * grows, so mobile browser chrome toggling back and forth settles after
     * at most one extension.
     */
    const checkField = (field: StarField) => {
        const width = field.container.offsetWidth;
        const height = field.container.offsetHeight;

        if (width !== field.width) {
            buildField(field);
        } else if (height > field.coveredHeight) {
            extendField(field, height);
        } else if (height < field.coveredHeight * rebuildShrinkRatio) {
            buildField(field);
        }
        // Smaller shrinks are ignored: overflow: hidden clips the excess stars.
    };

    // --- EVENT HANDLERS ---

    const scheduleResizeCheck = () => {
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
            resizeTimer = undefined;
            fields.forEach(checkField);
        }, resizeDebounceMs);
    };

    const onVisibilityChange = () => {
        fields.forEach(applyPlayState);
    };

    const onMotionPreferenceChange = (event: MediaQueryListEvent) => {
        reducedMotion = event.matches;
        fields.forEach(buildField);
    };

    const toggleMotionListener = (listen: boolean) => {
        if (!motionQuery) {
            return;
        }
        if (typeof (motionQuery as Partial<MediaQueryList>).addEventListener === 'function') {
            if (listen) motionQuery.addEventListener('change', onMotionPreferenceChange);
            else motionQuery.removeEventListener('change', onMotionPreferenceChange);
        } else {
            // Safari < 14 only supports the legacy listener API
            if (listen) motionQuery.addListener(onMotionPreferenceChange);
            else motionQuery.removeListener(onMotionPreferenceChange);
        }
    };

    const onIntersection = (entries: IntersectionObserverEntry[]) => {
        entries.forEach((entry) => {
            const field = fields.get(entry.target);
            if (!field) {
                return;
            }
            field.inView = entry.isIntersecting;
            applyPlayState(field);
        });
    };

    // --- LIFECYCLE ---

    const init = () => {
        const hasIntersectionObserver = typeof IntersectionObserver !== 'undefined';
        if (hasIntersectionObserver) {
            intersectionObserver = new IntersectionObserver(onIntersection, {
                rootMargin: viewportMargin,
            });
        }

        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(scheduleResizeCheck);
        } else {
            // Fires on orientation change too.
            window.addEventListener('resize', scheduleResizeCheck);
        }

        const containers = document.querySelectorAll<HTMLElement>('[dd-animation="background"]');

        containers.forEach((container) => {
            // Read per-container maximum star count and optional density
            const countAttr = parseInt(container.getAttribute('dd-star-count') ?? '', 10);
            const densityAttr = parseFloat(container.getAttribute('dd-star-density') ?? '');

            // Ensure overlay positioning
            if (!container.style.position) container.style.position = 'relative';
            if (!container.style.overflow) container.style.overflow = 'hidden';

            const field: StarField = {
                container,
                stars: [],
                maxCount: countAttr >= 0 ? countAttr : defaultMaxStars,
                density: densityAttr >= 0 ? densityAttr / 10000 : defaultDensity,
                width: 0,
                coveredHeight: 0,
                // Until the observer reports, assume offscreen (or always on without IO).
                inView: !hasIntersectionObserver,
            };

            fields.set(container, field);
            buildField(field);

            intersectionObserver?.observe(container);
            resizeObserver?.observe(container);
        });

        document.addEventListener('visibilitychange', onVisibilityChange);

        toggleMotionListener(true);

        try {
            baseStar.remove();
        } catch {
            // Ignore if we can't remove the baseStar
        }
    };

    const destroy = () => {
        window.removeEventListener('load', init);
        window.removeEventListener('resize', scheduleResizeCheck);
        document.removeEventListener('visibilitychange', onVisibilityChange);

        toggleMotionListener(false);

        intersectionObserver?.disconnect();
        resizeObserver?.disconnect();
        intersectionObserver = null;
        resizeObserver = null;
        window.clearTimeout(resizeTimer);

        fields.forEach(clearField);
        fields.clear();

        // Restore the template so the animation can be initialised again
        if (!baseStar.isConnected && templateParent?.isConnected) {
            templateParent.insertBefore(
                baseStar,
                templateNextSibling?.parentNode === templateParent ? templateNextSibling : null
            );
        }

        destroyActiveInstance = null;
    };

    destroyActiveInstance = destroy;

    if (document.readyState === 'complete') {
        init();
    } else {
        window.addEventListener('load', init, { once: true });
    }

    return destroy;
};

const exploreBackground = document.querySelector('.explore-background');
const backgroundMotion = window.anime;

if (exploreBackground && backgroundMotion?.svg?.createDrawable) {
  const reduceBackgroundMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const lineGroups = [...exploreBackground.querySelectorAll('[data-background-lines]')];
  const traces = lineGroups.map(group => {
    const paths = backgroundMotion.svg.createDrawable(group.querySelectorAll('path'), 0, .48);
    return backgroundMotion.animate(paths, {
      draw: ['0 .48', '0 1'],
      duration: 1000,
      delay: backgroundMotion.stagger(42),
      ease: 'linear',
      autoplay: false
    });
  });
  let frame;

  function renderBackground() {
    frame = undefined;
    const scroller = document.documentElement;
    const scrollable = scroller.scrollHeight - scroller.clientHeight;
    const isReduced = reduceBackgroundMotion.matches;
    const progress = isReduced || scrollable <= 0
      ? 1
      : Math.max(0, Math.min(1, window.scrollY / scrollable));

    traces.forEach(trace => trace.seek(progress * trace.duration));
    const offset = isReduced || scrollable <= 0 ? 0 : Math.round(progress * -36);
    lineGroups.forEach(group => group.setAttribute('transform', 'translate(0 ' + offset + ')'));
  }

  function scheduleBackground() {
    if (frame === undefined) frame = requestAnimationFrame(renderBackground);
  }

  window.addEventListener('scroll', scheduleBackground, { passive: true });
  window.addEventListener('resize', scheduleBackground);
  reduceBackgroundMotion.addEventListener('change', scheduleBackground);
  // Pool filters and expanded rows can change the available scroll distance.
  const resizeObserver = new ResizeObserver(scheduleBackground);
  resizeObserver.observe(document.body);
  renderBackground();
}

import {
    GestureHandlerStateEvent,
    GestureHandlerTouchEvent,
    GestureState,
    GestureStateEventData,
    GestureTouchEventData,
    HandlerType,
    Manager,
    PanGestureHandler,
    PanGestureHandlerOptions,
    install as installGestures
} from '@nativescript-community/gesturehandler';
import {
    AbsoluteLayout,
    Animation,
    AnimationDefinition,
    CSSType,
    Color,
    CoreTypes,
    EventData,
    GridLayout,
    Property,
    ScrollView,
    TouchGestureEventData,
    Utils,
    View,
    booleanConverter
} from '@nativescript/core';
import { VelocityTracker } from './VelocityTracker';
import { DEFAULT_FLING_VELOCITY, computeSnapIndex } from './snap';
const OPEN_DURATION = 200;
export let PAN_GESTURE_TAG = 12400;
const SWIPE_DISTANCE_MINIMUM = 10;
/** dp: the scroll view starts to scroll after the touch slop (8dp), the sheet has to decide before */
const SCROLL_VIEW_DRAG_SLOP = 3;
/** ms: after it the view of the touch is selecting its text, the drag is not for the sheet */
const LONG_PRESS_TIMEOUT = 400;

let debugEnabled = false;
/** Logs `[PBS]` lines to reproduce gesture issues: what the finger did, what the sheet decided */
export function setDebug(value: boolean) {
    debugEnabled = value;
}
function debugLog(...args: any[]) {
    if (debugEnabled) {
        console.log('[PBS]', Math.round(performance.now()), ...args);
    }
}
function debugWarn(...args: any[]) {
    if (debugEnabled) {
        console.warn('[PBS] WARN', Math.round(performance.now()), ...args);
    }
}

let scrollPanTargetClass: any;
/** iOS: the class of the target of the pan of the scroll view. A native class can be registered once: it is shared by all the sheets, each target knows its sheet */
function getScrollPanTargetClass() {
    if (!scrollPanTargetClass) {
        scrollPanTargetClass = (NSObject as any).extend(
            {
                handlePan(recognizer: UIPanGestureRecognizer) {
                    this.owner?.get()?.onScrollPanIOS(recognizer);
                }
            },
            {
                name: 'PersistentBottomSheetPanTarget',
                exposedMethods: { handlePan: { returns: interop.types.void, params: [interop.types.id] } }
            }
        );
    }
    return scrollPanTargetClass;
}

function transformAnimationValues({ translateX, translateY, scaleX, scaleY, ...values }) {
    // a copy: trData is applied again once the animation ends
    return {
        ...values,
        translate: { x: translateX || 0, y: translateY || 0 },
        scale: { x: scaleX || 1, y: scaleY || 1 }
    };
}

export interface BottomSheetEventData extends EventData {
    /** `animate` / `animated`: the step position (dp) the sheet goes to */
    position?: number;
    duration?: number;
}

/**
 * The attributes of a `<bottomsheet>`: the JSX typings of the svelte5 binding are built from this interface, so a
 * property is an element attribute when it is declared here. Merged into `PersistentBottomSheet` below.
 */
export interface PersistentBottomSheetProperties {
    /** the sheet content. In a template: `prop:bottomSheet` on the view */
    bottomSheet: View;
    /** the id of the list the sheet hands its scroll to */
    scrollViewId: string;
    /** the list the sheet hands its scroll to (set from `scrollViewId`). In a template: `prop:scrollView` on the view */
    scrollView: ScrollView;
    /** iOS: the list scrolls at every step (by default only at the full one, below it the finger moves the sheet). Dragged down at its top, it still moves the sheet down */
    scrollAtAnyStep: boolean;
    backdropColor: Color;
    /** the index in `steps` the sheet is at (mutable) */
    stepIndex: number;
    /** the heights (dp) the sheet snaps to */
    steps: number[];
    panGestureOptions: PanGestureHandlerOptions & { gestureId?: number };
    gestureEnabled: boolean;
    /** seconds of velocity added to where the finger released the sheet: a hard fling can skip steps */
    dragToss: number;
    /** dp/s above which a release is a fling: the sheet goes to the next step in the direction of the fling */
    flingVelocity: number;
    translationFunction?: (delta: number, max: number, progress: number) => { bottomSheet?: AnimationDefinition; backDrop?: AnimationDefinition };
}
export interface PersistentBottomSheet extends PersistentBottomSheetProperties {}

export const scrollViewProperty = new Property<PersistentBottomSheet, string>({
    name: 'scrollViewId',
    defaultValue: undefined,
    valueChanged: (target, oldValue, newValue) => {
        (target as any)._onScrollViewIdChanged(oldValue, newValue);
    }
});
export const bottomSheetProperty = new Property<PersistentBottomSheet, View>({
    name: 'bottomSheet',
    defaultValue: undefined,
    valueChanged: (target, oldValue, newValue) => {
        target._onBottomSheetChanged(oldValue, newValue);
    }
});
export const gestureEnabledProperty = new Property<PersistentBottomSheet, boolean>({
    name: 'gestureEnabled',
    defaultValue: true,
    valueConverter: booleanConverter
});
export const stepIndexProperty = new Property<PersistentBottomSheet, number>({
    name: 'stepIndex',
    defaultValue: 0
});
export const backdropColorProperty = new Property<PersistentBottomSheet, Color>({
    name: 'backdropColor',
    valueConverter: (c) => (c ? new Color(c) : null)
});
export const translationFunctionProperty = new Property<PersistentBottomSheet, Function>({
    name: 'translationFunction'
});

@CSSType('PersistentBottomSheet')
export class PersistentBottomSheet extends AbsoluteLayout {
    public scrollAtAnyStep: boolean = false;
    // isPanning = false;
    public backdropColor: Color = null;

    public stepIndex: number = 0;
    public panGestureOptions: PanGestureHandlerOptions & { gestureId?: number } = null;

    private backDrop: View;
    private panGestureHandler: PanGestureHandler;
    private _steps: number[] = [70];
    private isAnimating = false;
    private prevDeltaY = 0;
    private viewHeight = 0;
    private viewWidth = 0;
    // private bottomViewHeight = 0;

    private lastTouchY: number;
    private touchStartY: number;
    private touchStartX: number;
    private touchDownTime = 0;
    /** the touch went sideways, so it belongs to whatever is under the finger, not to the sheet */
    private touchIsHorizontal = false;
    private wasDraggingPanel = false;
    private gestureModeDecided = false;
    /** android: a finger is down, from the touch events */
    private touchActive = false;
    /** the pan gesture handler is dragging the sheet */
    private panHandlerActive = false;
    private restGuardTimer: ReturnType<typeof setTimeout>;
    private cancelSnapTimer: ReturnType<typeof setTimeout>;
    /** iOS: the pan of the list scroll view drives the sheet while the finger is in the list */
    private iosPanTarget: any;
    private iosPanScrollView: UIScrollView;
    private iosPan = { lastTranslation: 0, previousOffset: 0, sheetMoved: false, blocked: false };
    private _translationY = -1;
    /** iOS: the bottom safe area (px) the closed sheet was hidden under: it changes with a toolbar of the page, and the sheet peeks or goes too far if it is not hidden again */
    private hiddenSafeAreaBottom = 0;
    public gestureEnabled: boolean = true;
    private _scrollView: ScrollView;
    private _isScrollEnabled = true;

    private animation: Animation;
    /** the id of the last animation started: only that one cleans up when it ends */
    private animationRun = 0;
    private panHandlerEnabled: boolean;

    private _allowBottomSheetAdd = false;

    public dragToss: number = 0.05;
    public flingVelocity: number = DEFAULT_FLING_VELOCITY;

    constructor() {
        super();
        this.isPassThroughParentEnabled = true;
        this.on('layoutChanged', this.onLayoutChanged, this);
    }

    get steps() {
        const result = this._steps || (this.bottomSheet && (this.bottomSheet as any).steps);
        return result;
    }
    set steps(value: number[]) {
        const previous = this._steps;
        this._steps = value;
        if (!value?.length) {
            return;
        }
        const target = value[Math.min(this.stepIndex, value.length - 1)] ?? 0;
        // once laid out, a step that moved is animated to, and an animation under way is retargeted:
        // snapping there would be undone by the running animation, which still ends on the old step
        if (this.viewHeight !== 0 && previous && (this.animating || -this.translationY !== target)) {
            this.animateToPosition(target);
        } else {
            this.alignToStepPosition();
        }
    }

    // nativeGestureHandler: PanGestureHandler;
    protected initGestures() {
        // iOS: the pan gesture handler (the header) and the pan of the scroll view (the list) drive the sheet, the touch events are not needed
        if (this.scrollView && __ANDROID__) {
            this.scrollView.on('touch', this.onScrollViewTouch, this);
        }
        // Also listen to touch events on bottomSheet to detect gestures that start on children
        // overlaying the scrollView (headers, drag handles, buttons...). Those swallow the touch
        // so the scrollView listener never sees it, and shouldStartGesture rejects the pan handler
        // for anything inside the scrollView bounds. onBottomSheetTouch is a no-op while the
        // scrollView is touched, so the scrollView keeps driving the gesture when it is the target.
        if (this.bottomSheet && __ANDROID__) {
            this.bottomSheet.on('touch', this.onBottomSheetTouch, this);
        }
        const manager = Manager.getInstance();
        const options = { gestureId: PAN_GESTURE_TAG++, ...this.panGestureOptions };
        const gestureHandler = manager.createGestureHandler(HandlerType.PAN, options.gestureId, {
            shouldStartGesture: this.shouldStartGesture.bind(this),
            // simultaneousHandlers: [NATIVE_GESTURE_TAG],
            minDist: SWIPE_DISTANCE_MINIMUM,
            ...options
        });
        gestureHandler.on(GestureHandlerTouchEvent, this.onGestureTouch, this);
        gestureHandler.on(GestureHandlerStateEvent, this.onGestureState, this);
        gestureHandler.attachToView(this);
        this.panGestureHandler = gestureHandler as any;
        this.panHandlerEnabled = undefined;
    }
    protected shouldStartGesture(data) {
        const verdict = this.computeShouldStartGesture(data);
        debugLog('shouldStartGesture', verdict, `x=${Math.round(data.x)} y=${Math.round(data.y)}`, `position=${Math.round(-this.translationY)}`, `full=${this.isFullyExpanded}`);
        return verdict;
    }
    private computeShouldStartGesture(data) {
        if (this.steps.length === 0 || (this.steps.length === 1 && this.steps[0] === 0) || (this.stepIndex === 0 && this.steps[0] === 0)) {
            return false;
        }
        let deltaY = 0;
        if (__IOS__ && !this.iosIgnoreSafeArea) {
            deltaY -= Utils.layout.toDeviceIndependentPixels(this.getSafeAreaInsets().top);
        }
        const y = data.y + deltaY;
        if (y < this.viewHeight + this.translationY) {
            return false;
        }
        if (this._scrollView) {
            const posY = this._scrollView && this.scrollView.getLocationRelativeTo(this).y + deltaY;
            // iOS: the list only scrolls at the full step, below it the touch belongs to the sheet
            if (y >= posY && y <= posY + this.scrollView.getMeasuredHeight() && !(__IOS__ && !this.isFullyExpanded && !this.scrollAtAnyStep)) {
                return false;
            }
        }
        // Check if gesture is within bottomSheet horizontal bounds (for partial-width panels)
        if (this.bottomSheet) {
            const bsWidth = Utils.layout.toDeviceIndependentPixels(this.bottomSheet.getMeasuredWidth());
            if (bsWidth > 0 && bsWidth < this.viewWidth) {
                const loc = this.bottomSheet.getLocationRelativeTo(this);
                if (loc && (data.x < loc.x || data.x > loc.x + bsWidth)) {
                    return false;
                }
            }
        }
        return true;
    }
    get translationY() {
        return this._translationY;
    }
    set translationY(value: number) {
        // Do we still need this? it had some bad side effect
        // where the scrollview would start with isScrollEnabled= false from alignToStepPosition
        // if (this._translationY !== -1) {
        //     this.isScrollEnabled = value === 0;
        // }
        this._translationY = value;
    }
    get isFullyExpanded() {
        return -this.translationY >= this.translationMaxOffset - 0.5;
    }
    get translationMaxOffset() {
        const steps = this.steps;
        return steps[steps.length - 1];
    }
    initNativeView() {
        super.initNativeView();

        if (this.gestureEnabled) {
            this.initGestures();
        }
        // After native view recreation bottomSheet is kept but scrollView is not: children get
        // their native views after ours, so look it up again once the sheet is loaded.
        if (!this.scrollView && this.bottomSheet && this.scrollViewId) {
            this._onScrollViewIdChanged(null, this.scrollViewId);
        }
    }
    disposeNativeView() {
        // this.off('layoutChanged', this.onLayoutChange, this);
        if (this.scrollView) {
            this.scrollView.off('touch', this.onScrollViewTouch, this);
            if (__IOS__) {
                this.detachScrollPanIOS();
            }
            this.scrollView = null;
        }
        // Keep bottomSheet: native views can be recreated while the JS tree survives (Android
        // activity recreation), and nulling it would remove the sheet from the tree for good.
        if (this.bottomSheet) {
            this.bottomSheet.off('touch', this.onBottomSheetTouch, this);
        }
        super.disposeNativeView();
        if (this.panGestureHandler) {
            this.panGestureHandler.off(GestureHandlerTouchEvent, this.onGestureTouch, this);
            this.panGestureHandler.off(GestureHandlerStateEvent, this.onGestureState, this);
            this.panGestureHandler.detachFromView();
            this.panGestureHandler = null;
        }
        // if (this.nativeGestureHandler) {
        //     // this.nativeGestureHandler.off(GestureHandlerTouchEvent, this.onNativeGestureTouch, this);
        //     // this.nativeGestureHandler.off(GestureHandlerStateEvent, this.onNativeGestureState, this);
        //     this.nativeGestureHandler.detachFromView();
        //     this.nativeGestureHandler = null;
        // }
    }
    [gestureEnabledProperty.setNative](value: boolean) {
        if (this.panGestureHandler) {
            this.setPanHandlerEnabled(value);
        } else if (value && !this.panGestureHandler) {
            this.initGestures();
        }
    }
    [stepIndexProperty.setNative](value: number) {
        // no such step yet: the steps are about to change, and their setter moves the sheet
        if (this.viewHeight !== 0 && this.steps?.[value] !== undefined) {
            // we are layed out
            this.animateToPosition(this.steps[value]);
        }
    }
    [backdropColorProperty.setNative](value: Color) {
        if (!this.backDrop && this.bottomSheet) {
            const index = this.getChildIndex(this.bottomSheet);
            this.addBackdropView(index);
        }
    }
    protected addBackdropView(index: number) {
        this.backDrop = new AbsoluteLayout();
        this.backDrop.width = this.backDrop.height = {
            unit: '%',
            value: 100
        };
        this.backDrop.backgroundColor = this.backdropColor;
        this.backDrop.opacity = 0;
        this.backDrop.isUserInteractionEnabled = false;
        this.insertChild(this.backDrop, index);
    }

    get scrollView() {
        return this._scrollView;
    }
    set scrollView(value: ScrollView) {
        if (this._scrollView === value) {
            return;
        }
        if (this._scrollView) {
            this.scrollView.off('touch', this.onScrollViewTouch, this);
            if (__IOS__) {
                this.detachScrollPanIOS();
            }
        }
        this._scrollView = value;

        if (value) {
            if (this.gestureEnabled && __ANDROID__) {
                value.on('touch', this.onScrollViewTouch, this);
            }
            if (__IOS__) {
                if (value.nativeViewProtected) {
                    this.attachScrollPanIOS(value.nativeViewProtected);
                } else {
                    value.once('loaded', () => this._scrollView === value && this.attachScrollPanIOS(value.nativeViewProtected));
                }
            }
            value.isScrollEnabled = this._isScrollEnabled;
        }
    }
    private _onScrollViewIdChanged(oldValue: string, newValue: string) {
        if (newValue && this.bottomSheet) {
            if (this.bottomSheet.isLoaded) {
                const view: ScrollView = this.bottomSheet.getViewById(newValue);
                this.scrollView = view;
            } else {
                this.bottomSheet.once('loaded', () => {
                    const view: ScrollView = this.bottomSheet.getViewById(newValue);
                    this.scrollView = view;
                });
            }
        } else {
            this.scrollView = null;
        }
    }
    addChild(child) {
        if (child === this.bottomSheet && !this._allowBottomSheetAdd) {
            return;
        }
        super.addChild(child);
    }
    _onBottomSheetChanged(oldValue: View, newValue: View) {
        if (oldValue === newValue) {
            return;
        }
        if (oldValue) {
            this.removeChild(oldValue);
        }
        if (newValue) {
            newValue.iosOverflowSafeAreaEnabled = false;
            if (!newValue.width) {
                newValue.width = {
                    unit: '%',
                    value: 100
                };
            }
            // newValue.top = {
            //     unit: 'px',
            //     value: this.viewHeight
            // };
            // newValue.verticalAlignment = 'bottom';
            // newValue.on('layoutChanged', this.onBottomLayoutChange, this);
            let index;
            if (!newValue.parent) {
                index = this.getChildrenCount();
                this._allowBottomSheetAdd = true;
                this.addChild(newValue);
                this._allowBottomSheetAdd = false;
            } else {
                index = this.getChildIndex(newValue);
            }
            if (!this.backDrop && this.backdropColor) {
                this.addBackdropView(index);
            }
            if (this.scrollViewId) {
                this._onScrollViewIdChanged(null, this.scrollViewId);
            }
        }
    }

    /** `hideUnderSafeArea`: the closed sheet goes under the safe area. Not while it is dragged: it would jump when it reaches its bottom */
    computeTranslationData(hideUnderSafeArea = true) {
        const max = this.translationMaxOffset;
        let value = this._translationY;
        const progress = -value / max;
        if (__IOS__ && hideUnderSafeArea && progress === 0 && !this.iosIgnoreSafeArea) {
            // if this is the 0 steop ensure it gets hidden even with safeArea
            const safeArea = this.getSafeAreaInsets();
            this.hiddenSafeAreaBottom = safeArea.bottom;
            value += Utils.layout.toDeviceIndependentPixels(safeArea.bottom);
        }
        if (this.translationFunction) {
            return this.translationFunction(value, max, progress);
        }
        return {
            bottomSheet: {
                translateY: value
            },
            backDrop: {
                opacity: progress
            }
        };
    }
    private alignToStepPosition() {
        if (!this.bottomSheet) {
            return;
        }

        const steps = this.steps;
        const step = steps[Math.min(this.stepIndex, steps.length - 1)] ?? 0;
        const ty = step;
        this.translationY = -ty;
        const data = this.computeTranslationData();
        this.applyTrData(data);
        this.updateScrollEnabledIOS(ty);
    }
    private onLayoutChanged(event: EventData) {
        const contentView = event.object as GridLayout;
        const height = Math.round(Utils.layout.toDeviceIndependentPixels(contentView.getMeasuredHeight()));
        const width = Math.round(Utils.layout.toDeviceIndependentPixels(contentView.getMeasuredWidth()));
        this.viewHeight = height;
        this.viewWidth = width;
        debugLog('layout', `height=${height} width=${width}`, `steps=${JSON.stringify(this.steps)}`, __IOS__ ? `safeArea=${JSON.stringify(this.getSafeAreaInsets())}` : '');
        if (this.bottomSheet) {
            this.bottomSheet.top = {
                unit: 'px',
                value: contentView.getMeasuredHeight()
            };
        }
        if (this.translationY === -1) {
            this.alignToStepPosition();
        } else if (__IOS__ && this.translationY === 0 && !this.animating && !this.iosIgnoreSafeArea && this.getSafeAreaInsets().bottom !== this.hiddenSafeAreaBottom) {
            // closed: the safe area changed (a bottom toolbar came or left), hide the sheet under the new one
            this.alignToStepPosition();
        }
    }
    private get scrollViewVerticalOffset() {
        if (__ANDROID__) {
            // a text view is wrapped: the scrolling view is its inner one
            const { nativeTextViewProtected } = this.scrollView as ScrollView & { nativeTextViewProtected?: android.view.View };
            const scrollingView = nativeTextViewProtected ?? this.scrollView.nativeViewProtected;
            return (scrollingView as androidx.core.view.ScrollingView).computeVerticalScrollOffset() / Utils.layout.getDisplayDensity();
        } else {
            return (this.scrollView.nativeViewProtected as UIScrollView).contentOffset.y;
        }
    }
    // private set scrollViewVerticalOffset(value: number) {
    //     if (__ANDROID__) {
    //         (this.scrollView.nativeViewProtected as androidx.recyclerview.widget.RecyclerView).scrollTo(0, 0);
    //     } else {
    //         (this.scrollView.nativeViewProtected as UIScrollView).contentOffset = CGPointMake(this.scrollView.nativeViewProtected.contentOffset.x, 0);
    //     }
    // }
    get isScrollEnabled() {
        return this._isScrollEnabled;
    }
    set isScrollEnabled(value: boolean) {
        // the view can differ from what was asked (the pan of the list on iOS)
        if (this._isScrollEnabled !== value || (this.scrollView && this.scrollView.isScrollEnabled !== value)) {
            this._isScrollEnabled = value;
            if (this.scrollView) {
                // this only works if the scrollView component supports isScrollEnabled
                // otherwise the interaction wont be nice
                this.scrollView.isScrollEnabled = value;
            }
        }
    }
    /** iOS: the list scrolls only at the full step: below it the touch belongs to the sheet, and the list stays at its top */
    private updateScrollEnabledIOS(position: number) {
        if (!__IOS__) {
            return;
        }
        const full = this.scrollAtAnyStep || position >= this.translationMaxOffset - 0.5;
        this.isScrollEnabled = full;
        const scrollView = this.iosPanScrollView;
        if (!full && scrollView) {
            const top = -scrollView.adjustedContentInset.top;
            if (scrollView.contentOffset.y !== top) {
                scrollView.contentOffset = CGPointMake(scrollView.contentOffset.x, top);
            }
        }
    }
    scrollViewTouched = false;
    private onBottomSheetTouch(event: TouchGestureEventData) {
        if (!this.scrollViewTouched) {
            this.onTouch(event);
        }
    }
    private onScrollViewTouch(event: TouchGestureEventData) {
        if (event.action === 'up' || event.action === 'cancel') {
            this.scrollViewTouched = false;
        } else {
            this.scrollViewTouched = true;
        }
        this.onTouch(event, true);
    }
    /** The finger starts to drag the sheet: `dragStart` lets the content let go of what it holds (the focus of a text, a selection) */
    private notifyDragStart() {
        this.notify({ eventName: 'dragStart' });
    }
    vt: VelocityTracker | null = null;
    private onTouch(event: TouchGestureEventData, fromScrollView = false) {
        let touchY;
        let touchX;
        // touch event gives you relative touch which varies with translateY
        // so we use touch location in the window
        if (__ANDROID__) {
            const motionEvent = event.android as android.view.MotionEvent;
            touchY = Utils.layout.toDeviceIndependentPixels(motionEvent.getRawY());
            touchX = Utils.layout.toDeviceIndependentPixels(motionEvent.getRawX());
        } else if (__IOS__) {
            const location = (event.ios.touches.anyObject() as UITouch).locationInView(null);
            touchY = location.y;
            touchX = location.x;
        }
        // the pointer coordinates are relative to the view, which moves with the finger: its velocity would be about 0
        if (this.cancelSnapTimer) {
            clearTimeout(this.cancelSnapTimer);
            this.cancelSnapTimer = null;
        }
        if (event.action === 'down') {
            if (this.wasDraggingPanel) {
                debugWarn('touch down while wasDraggingPanel is still set: the last touch never ended', this.debugState());
            }
            debugLog('touch down', this.debugState());
            this.touchActive = true;
            this.vt = VelocityTracker.obtain();
            this.vt.addMovement(touchX, touchY);
            this.lastTouchY = null;
            this.touchStartY = touchY;
            this.touchStartX = touchX;
            this.touchDownTime = Date.now();
            this.touchIsHorizontal = false;
            this.wasDraggingPanel = false;
            this.gestureModeDecided = false;
        } else if (event.action === 'up' || event.action === 'cancel') {
            this.vt?.addMovement(touchX, touchY);
            debugLog('touch', event.action, this.debugState());
            // A 'cancel' mid-drag is sent by tap handlers, and the touch goes on, or by a parent that took it, and it is over:
            // wait to know which, otherwise the sheet stays where the finger left it
            if (this.wasDraggingPanel && event.action === 'cancel') {
                debugWarn('touch cancel while dragging the sheet', this.debugState());
                this.cancelSnapTimer = setTimeout(() => {
                    this.cancelSnapTimer = null;
                    if (this.wasDraggingPanel) {
                        debugWarn('no touch after a cancel while dragging: snapping', this.debugState());
                        this.wasDraggingPanel = false;
                        this.touchActive = false;
                        this.vt?.recycle();
                        this.snapToStep('android-touch-cancel', -this.translationY, 0);
                    }
                }, 150);
                return;
            }
            this.touchActive = false;
            // If we were dragging the panel, animate to the step the fling or the position says
            if (this.wasDraggingPanel) {
                this.vt?.computeCurrentVelocity(1000);
                // up when the finger goes up: the touch y goes down
                const velocityUp = -(this.vt?.getYVelocity() ?? 0);
                this.vt?.recycle();
                const y = touchY - (this.lastTouchY || touchY);
                this.snapToStep('android-touch', -(this.translationY + y), velocityUp);
                this.wasDraggingPanel = false;
            }
            this.armRestGuard();

            // only reset on bottomsheet up/cancel event (will happen after scrollView up/cancel)
            // because doing it in scrollView could trigger unwanted scroll events breaking things
            if (this.scrollViewTouched) {
                this.isScrollEnabled = true;
            }

            // Only reset touchStartY on 'up', not on 'cancel' (@tap elements send cancel mid-gesture)
            // if (event.action === 'up') {
            this.touchStartY = null;
            // }
            this.lastTouchY = null;
            this.touchIsHorizontal = false;

            // Reset dragging state on any end event
            this.wasDraggingPanel = false;
        } else if (event.action === 'move') {
            // On Android sometimes we don't get the down event but we get move events
            // so initialize touchStartY if needed
            if (this.touchStartY === undefined) {
                debugLog('touch move without down', this.debugState());
                this.touchActive = true;
                this.vt = VelocityTracker.obtain();
                this.lastTouchY = null;
                this.touchStartY = touchY;
                this.touchStartX = touchX;
                this.touchDownTime = Date.now();
                this.touchIsHorizontal = false;
                this.wasDraggingPanel = false;
                this.gestureModeDecided = false;
            }
            this.vt?.addMovement(touchX, touchY);

            const deltaY = touchY - this.touchStartY;
            const absDeltaY = Math.abs(deltaY);

            // This path is a plain touch listener, so the pan gesture handler options never reach it.
            // Without them a horizontal drag over a child that pans or zooms - a chart, a pager -
            // still flips us into panel dragging on the first pixel of vertical drift, and the
            // cancelAllGestures() below then kills that child's handlers. So honour here the same
            // options the caller passed for the gesture handler. Opt in: with no panGestureOptions
            // nothing below changes
            if (!this.wasDraggingPanel && this.panGestureOptions) {
                const { failOffsetXEnd, failOffsetXStart, minDist } = this.panGestureOptions;
                const deltaX = touchX - this.touchStartX;
                if (
                    this.touchIsHorizontal ||
                    (failOffsetXEnd !== undefined && deltaX > failOffsetXEnd) ||
                    (failOffsetXStart !== undefined && deltaX < failOffsetXStart)
                ) {
                    // one way for the rest of the touch, like the handler's own fail offsets
                    this.touchIsHorizontal = true;
                    this.lastTouchY = touchY;
                    return;
                }
                if (minDist !== undefined && absDeltaY < minDist) {
                    this.lastTouchY = touchY;
                    return;
                }
            }

            if (!this.wasDraggingPanel) {
                // a tap moves a few pixels: only a real drag takes the touch from the children, a button would lose its tap
                const slop = fromScrollView ? SCROLL_VIEW_DRAG_SLOP : (this.panGestureOptions?.minDist ?? SWIPE_DISTANCE_MINIMUM);
                if (absDeltaY < slop || (fromScrollView && Date.now() - this.touchDownTime > LONG_PRESS_TIMEOUT)) {
                    this.lastTouchY = touchY;
                    return;
                }
            }

            // Check current scroll position
            const currentScrollY = this._scrollView ? this.scrollViewVerticalOffset : 0;
            const isAtTop = currentScrollY === 0;

            // If not yet dragging panel, check if we should start (one-way transition)
            if (!this.wasDraggingPanel) {
                let shouldStartDraggingPanel = false;

                // wait for a clear direction: a swipe up drags the panel even over a scrolled list
                if (absDeltaY >= SWIPE_DISTANCE_MINIMUM) {
                    if (deltaY > 0) {
                        // Swiping DOWN - start dragging panel if reached top
                        shouldStartDraggingPanel = isAtTop;
                    } else {
                        // Swiping UP - expand the panel first, wherever the list is scrolled:
                        // a list scrolled to its end would otherwise leave its last items out of reach
                        const maxOffset = this.translationMaxOffset;
                        const isPanelFullyExpanded = Math.abs(this.translationY + maxOffset) < 1;
                        shouldStartDraggingPanel = !isPanelFullyExpanded;
                    }
                }

                if (shouldStartDraggingPanel) {
                    // Switch to panel dragging mode (one-way, won't switch back during this gesture)
                    debugLog('touch: dragging the sheet from the touch events', this.debugState(), `deltaY=${Math.round(deltaY)}`);
                    this.wasDraggingPanel = true;
                    this.isScrollEnabled = false;
                    this.cancelAllGestures();
                    this.notifyDragStart();
                } else {
                    // Keep scrolling the list
                    if (!this.gestureModeDecided && !isAtTop) {
                        this.gestureModeDecided = true;
                        this.isScrollEnabled = true;
                    }
                }
            } else {
                const maxOffset = this.translationMaxOffset;
                const isPanelFullyExpanded = Math.abs(this.translationY + maxOffset) < 1;
                // if dragged to the top we can enable back scrolling
                if (isPanelFullyExpanded) {
                    this.wasDraggingPanel = false;
                    this.gestureModeDecided = true;
                    this.isScrollEnabled = true;
                }
            }

            // Execute the current mode
            if (this.wasDraggingPanel) {
                // Handle panel drag
                const y = touchY - (this.lastTouchY ?? touchY);
                const trY = this.constrainY(this.translationY + y);
                this.translationY = trY;
                const trData = this.computeTranslationData();
                this.applyTrData(trData);
            }
            // else: let native scroll happen (do nothing)
            this.lastTouchY = touchY;
        }
    }

    /**
     * iOS: the list is dragged by its own pan, which never stops: the sheet and the list share what the finger moves.
     * The list is kept where it is while the sheet moves (it is at its top to let the sheet move), and the sheet leaves what it cannot move to the list.
     * A target of that pan gets every change, even when the touch events of the view are cancelled by the scroll view.
     */
    private attachScrollPanIOS(scrollView: UIScrollView) {
        if (this.iosPanScrollView === scrollView) {
            return;
        }
        this.detachScrollPanIOS();
        this.iosPanTarget = getScrollPanTargetClass().new();
        this.iosPanTarget.owner = new WeakRef(this);
        this.iosPanScrollView = scrollView;
        scrollView.panGestureRecognizer.addTargetAction(this.iosPanTarget, 'handlePan');
    }

    private detachScrollPanIOS() {
        if (this.iosPanScrollView && this.iosPanTarget) {
            this.iosPanScrollView.panGestureRecognizer.removeTargetAction(this.iosPanTarget, 'handlePan');
        }
        this.iosPanTarget = null;
        this.iosPanScrollView = null;
    }

    private onScrollPanIOS(recognizer: UIPanGestureRecognizer) {
        const scrollView = this.iosPanScrollView;
        if (!scrollView || !this.gestureEnabled) {
            return;
        }
        const state = recognizer.state;
        const translation = recognizer.translationInView(scrollView).y;
        const pan = this.iosPan;
        if (state === UIGestureRecognizerState.Began) {
            // what the list already followed of the finger is taken back to know where it was
            pan.lastTranslation = translation;
            pan.previousOffset = scrollView.contentOffset.y + translation;
            pan.sheetMoved = false;
            pan.blocked = this.animating || this.steps.length < 2;
            debugLog('list pan began', `scrollEnabled=${scrollView.scrollEnabled}`, `offset=${Math.round(scrollView.contentOffset.y)}`, `blocked=${pan.blocked}`, this.debugState());
            if (!this.isFullyExpanded && !this.scrollAtAnyStep) {
                debugWarn('list pan began below the full step: the list should not scroll', this.debugState());
            }
            return;
        }
        if (state === UIGestureRecognizerState.Changed) {
            const dy = translation - pan.lastTranslation;
            pan.lastTranslation = translation;
            if (pan.blocked || !dy) {
                pan.previousOffset = scrollView.contentOffset.y;
                return;
            }
            const inset = scrollView.adjustedContentInset;
            const top = -inset.top;
            const position = -this.translationY;
            const offset = pan.previousOffset;
            let sheetMove = 0;
            let newOffset: number = null;
            if (dy < 0) {
                // finger up: the sheet rises while the list is at its top, what it cannot rise is for the list
                if (offset <= top + 0.5 && !this.scrollAtAnyStep) {
                    sheetMove = Math.min(-dy, this.translationMaxOffset - position);
                    newOffset = top + (-dy - sheetMove);
                }
            } else {
                // finger down: the list goes back to its top, then the sheet goes down
                const listMove = Math.min(dy, Math.max(0, offset - top));
                const rest = dy - listMove;
                if (rest > 0 && position > 0) {
                    sheetMove = -Math.min(rest, position);
                    newOffset = top;
                }
            }
            if (sheetMove) {
                pan.sheetMoved = true;
                this.translationY = this.constrainY(this.translationY - sheetMove);
                this.applyTrData(this.computeTranslationData(false));
            }
            if (newOffset !== null && (sheetMove || pan.sheetMoved)) {
                scrollView.contentOffset = CGPointMake(scrollView.contentOffset.x, newOffset);
            }
            pan.previousOffset = scrollView.contentOffset.y;
            return;
        }
        if (state === UIGestureRecognizerState.Ended || state === UIGestureRecognizerState.Cancelled || state === UIGestureRecognizerState.Failed) {
            debugLog('list pan ended', `state=${state}`, `sheetMoved=${pan.sheetMoved}`, this.debugState());
            if (pan.sheetMoved) {
                pan.sheetMoved = false;
                // the scroll view moves with the finger: its own frame sees the velocity of the finger against itself, the window sees the real one
                const velocity = recognizer.velocityInView(null).y;
                debugLog('list pan velocity', `window=${Math.round(velocity)}`, `list=${Math.round(recognizer.velocityInView(scrollView).y)}`);
                // the list does not go on with what is left of the finger, the end of the animation gives scrolling back at the full step
                this.isScrollEnabled = false;
                // finger down: the sheet goes down
                this.snapToStep('ios-list-pan', -this.translationY, -velocity);
            }
        }
    }

    private onGestureState(args: GestureStateEventData) {
        const { state, prevState, extraData } = args.data;
        debugLog(
            'pan handler',
            `${GestureState[prevState]} -> ${GestureState[state]}`,
            this.debugState(),
            `velocityY=${Math.round(extraData?.velocityY)}`,
            `translationY=${Math.round(extraData?.translationY)}`
        );
        this.panHandlerActive = state === GestureState.ACTIVE;
        if (state === GestureState.ACTIVE && prevState !== GestureState.ACTIVE) {
            this.notifyDragStart();
        }
        // we're manually dragging panel via onTouch: the handler was cancelled, its end is not ours.
        // But an end is a finger that left, if the touch events never told us the sheet would stay where it is
        if (this.wasDraggingPanel) {
            if (state !== GestureState.END) {
                return;
            }
            debugWarn('pan handler ended while wasDraggingPanel is set: the touch up never came', this.debugState());
            this.wasDraggingPanel = false;
        }
        if (prevState === GestureState.ACTIVE) {
            const { velocityY, translationY } = extraData;
            const y = translationY - this.prevDeltaY;
            // the velocity of the handler is in the window: down is positive
            this.snapToStep('pan-handler', -(this.translationY + y), -velocityY);
        }
        // a stale delta would make the next drag jump
        if (state !== GestureState.ACTIVE) {
            this.prevDeltaY = 0;
        }
    }

    /** Setting `enabled` cancels the handler while the finger drags with it: only when it changes */
    private setPanHandlerEnabled(value: boolean) {
        if (this.panGestureHandler && this.panHandlerEnabled !== value) {
            this.panHandlerEnabled = value;
            this.panGestureHandler.enabled = value;
        }
    }

    /** a step can be refused to the gestures. `index` is the index of the step */
    canAnimateToStep(index: number) {
        return true;
    }

    private debugState() {
        return `[position=${Math.round(-this.translationY)} stepIndex=${this.stepIndex} animating=${this.animating} dragging=${this.wasDraggingPanel} touch=${this.touchActive} pan=${this.panHandlerActive}]`;
    }

    /** The sheet is released at `position` (dp) with `velocityUp` (dp/s, positive when it goes up) */
    private snapToStep(source: string, position: number, velocityUp: number) {
        const steps = this.steps;
        const clamped = Math.max(0, Math.min(position, this.translationMaxOffset));
        const stepIndex = computeSnapIndex({
            steps,
            canSnapTo: (index) => this.canAnimateToStep(index),
            position: clamped,
            velocity: velocityUp,
            flingVelocity: this.flingVelocity,
            projection: this.dragToss
        });
        const destSnapPoint = steps[stepIndex];
        const duration = Math.min(Math.abs(destSnapPoint - clamped) * 2, OPEN_DURATION);
        debugLog(
            'snap',
            source,
            `position=${Math.round(position)}`,
            `velocityUp=${Math.round(velocityUp)}`,
            `fling=${this.flingVelocity}`,
            `toss=${this.dragToss}`,
            `-> step ${stepIndex} (${destSnapPoint})`,
            `duration=${Math.round(duration)}`
        );
        stepIndexProperty.nativeValueChange(this, stepIndex);
        this.animateToPosition(destSnapPoint, duration);
    }

    /**
     * Android: the sheet must not stay between 2 steps. Some touch sequences never end for us (a child took the touch, a handler cancelled it):
     * once nothing touches or animates the sheet, it goes to the nearest step.
     */
    private armRestGuard() {
        if (!__ANDROID__) {
            return;
        }
        clearTimeout(this.restGuardTimer);
        this.restGuardTimer = setTimeout(() => {
            this.restGuardTimer = null;
            if (this.touchActive || this.panHandlerActive || this.animating || this.wasDraggingPanel || !this.steps?.length) {
                return;
            }
            const position = -this.translationY;
            const restIndex = this.steps.findIndex((step) => Math.abs(step - position) < 1);
            if (restIndex !== -1) {
                // a drag by hand to a step (the full one) ends without a snap: its index is still the one of the step the drag started from
                if (restIndex !== this.stepIndex) {
                    stepIndexProperty.nativeValueChange(this, restIndex);
                }
                return;
            }
            debugWarn('the sheet rests between 2 steps: snapping to the nearest', this.debugState());
            this.snapToStep('rest-guard', position, 0);
        }, 150);
    }

    public animateStepIndex(stepIndex, duration?: number, curve?) {
        const steps = this.steps;
        stepIndexProperty.nativeValueChange(this, stepIndex);
        const destSnapPoint = steps[stepIndex];
        this.animateToPosition(destSnapPoint, duration, curve);
    }
    private onGestureTouch(args: GestureTouchEventData) {
        // Ignore pan gesture handler when we're manually dragging panel via onTouch
        if (this.wasDraggingPanel) {
            return;
        }

        const data = args.data;
        if (data.state !== GestureState.ACTIVE) {
            return;
        }
        const deltaY = data.extraData.translationY;
        if (this.isAnimating || deltaY === 0) {
            this.prevDeltaY = deltaY;
            return;
        }
        const y = deltaY - this.prevDeltaY;
        const trY = this.constrainY(this.translationY + y);
        this.translationY = trY;
        const trData = this.computeTranslationData(false);
        this.applyTrData(trData);
        this.prevDeltaY = deltaY;
    }

    private applyTrData(trData: { [k: string]: any }) {
        Object.keys(trData).forEach((k) => {
            const { target, ...others } = trData[k];
            if (target) {
                Object.assign(target, others);
            }
            if (this[k]) {
                Object.assign(this[k], others);
            }
        });
    }

    private constrainY(y) {
        return Math.max(Math.min(y, 0), -this.translationMaxOffset);
    }

    animating = false;
    private async animateToPosition(position, duration = OPEN_DURATION, curve = CoreTypes.AnimationCurve.easeOut) {
        if (this.animation) {
            debugWarn('animateToPosition: cancelling the running animation', `to=${position}`, this.debugState());
            this.animation.cancel();
            // on iOS cancel() never settles play(), so the cancelled call never reaches its finally block
            this.animation = null;
        }
        // nothing runs behind `animating` once the animation is gone: never let it block the sheet
        this.animating = false;
        const runId = ++this.animationRun;
        debugLog('animate', `to=${position}`, `duration=${Math.round(duration)}`, this.debugState());
        this.notify({ eventName: 'animate', position, duration });

        this.animating = true;
        // iOS: below the full step the list does not scroll, the touch is for the sheet
        if (__IOS__ && position < this.translationMaxOffset - 0.5) {
            this.isScrollEnabled = false;
        }
        if (this._scrollView && __ANDROID__) {
            // on android we get unwanted scroll effect while "swipping the view"
            // cancel the views touches before animation to prevent that
            const time = Date.now();
            const event = android.view.MotionEvent.obtain(time, time, android.view.MotionEvent.ACTION_CANCEL, 0, 0, 0);
            event.setAction(android.view.MotionEvent.ACTION_CANCEL);
            this.scrollView.nativeViewProtected.dispatchTouchEvent(event);
        }
        // const height = this.bottomViewHeight;
        this.translationY = -position;
        const trData = this.computeTranslationData();
        const params = Object.keys(trData)
            .map((k) => {
                const data = trData[k];
                if (data.target) {
                    return Object.assign(
                        {
                            curve,
                            duration
                        },
                        transformAnimationValues(trData[k])
                    );
                } else if (this[k]) {
                    return Object.assign(
                        {
                            target: this[k],
                            curve,
                            duration
                        },
                        transformAnimationValues(trData[k])
                    );
                }
            })
            .filter((a) => !!a);
        if (debugEnabled) {
            debugLog('animation params', JSON.stringify((params as Record<string, any>[]).map(({ target, ...others }) => ({ target: target?.constructor?.name, ...others }))));
        }
        let animation: Animation = null;
        let watchdog: ReturnType<typeof setTimeout>;
        try {
            animation = new Animation(params);
            this.animation = animation;
            if (debugEnabled) {
                watchdog = setTimeout(() => debugWarn('animation not settled long after its duration', `to=${position}`, this.debugState()), duration + 500);
            }
            await animation.play();
        } catch (err) {
            console.error('BottomSheet animation cancelled', err);
        } finally {
            clearTimeout(watchdog);
            // otherwise a newer call has taken over
            if (this.animationRun === runId) {
                // first: what runs below can start a new animation (the pan handler is cancelled when it is enabled again)
                this.animation = null;
                this.animating = false;
                // a cancelled animation can still write its own target when its CAAnimation starts,
                // and a hidden layer (app in background) never starts one: commit the end position
                this.applyTrData(trData);
                if (__ANDROID__) {
                    // With a SurfaceView under the window (a map), Android crops the window to what
                    // its views covered at the last layout: a translation is no layout, so once the
                    // sheet moved, views where it no longer is would stay cut off without one.
                    this.nativeViewProtected?.requestLayout();
                }
                if (__IOS__) {
                    this.updateScrollEnabledIOS(position);
                } else {
                    this.isScrollEnabled = true;
                }
                debugLog('animated', `to=${position}`, this.debugState());
                // only a closed step (0) takes no gesture: a first step above 0 is a peek which can be dragged up
                this.setPanHandlerEnabled(!(this.stepIndex === 0 && this.steps[0] === 0));
                this.notify({ eventName: 'animated', position, duration });
            }
        }
    }
}

backdropColorProperty.register(PersistentBottomSheet);
scrollViewProperty.register(PersistentBottomSheet);
bottomSheetProperty.register(PersistentBottomSheet);
gestureEnabledProperty.register(PersistentBottomSheet);
translationFunctionProperty.register(PersistentBottomSheet);
stepIndexProperty.register(PersistentBottomSheet);

export function install() {
    installGestures();
}

<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { ChevronDown, LogIn, LogOut, Search, SlidersHorizontal, X } from "@lucide/svelte";
  import type { PerformerId, Song, SongFilters, SortKey } from "@songbook/shared";
  import { filterSongs, performers, searchSongs, sortSongs } from "@songbook/shared";
  import BottomSheet from "./BottomSheet.svelte";
  import SongCard from "./SongCard.svelte";
  import SongDetail from "./SongDetail.svelte";
  import SongForm, { type AdminTab } from "./SongForm.svelte";
  import KaraokeOmnibar from "./KaraokeOmnibar.svelte";
  import Recommendations from "./Recommendations.svelte";
  import Snackbar from "./Snackbar.svelte";
  import { createPerformance, fetchFavoriteSongIds, fetchPublicData, setSongFavorite } from "../api";
  import { readCachedPublicData, saveCachedPublicData } from "../db";
  import {
    drainOfflineQueue,
    cancelPerformanceOrQueue,
    enqueuePerformanceCancel,
    enqueuePerformanceCreate,
    classifyQueueError,
    queueCounts,
    queueItems,
    markQueueItemFailed,
    discardQueueItem,
    retryQueueItem,
    subscribeQueue,
    type QueueCounts
  } from "../offlineQueue";
  import { auth, AuthRequiredError } from "../auth.svelte";
  import { onlineStatus } from "../online.svelte";
  import { today } from "../today.svelte";
  import { snackbar } from "../snackbar.svelte";
  import { whileSubjectCurrent } from "../subjectBound";
  import { createSpring, GENTLE } from "../spring";
  import { chipStagger } from "../chipStagger";
  import { chipsHeight } from "../chipsHeight";
  import { karaoke } from "../karaoke.svelte";
  import { mergeSpring, springWidth } from "../pillMorph";

  type QueueItem = Awaited<ReturnType<typeof queueItems>>[number];

  // The server's background fill has about 30 seconds to finish.
  const COUNTRY_FILL_POLL_MS = [3_000, 5_000, 10_000, 15_000];

  let songs = $state<Song[]>([]);
  let catalogVersion = $state(0);
  let query = $state("");
  let sortKey = $state<SortKey>("recentAdded");
  let filters = $state<SongFilters>({});
  let favoriteSongIds = $state<string[]>([]);
  let favoriteOwnerSubject = $state<string | null>(null);
  let favoriteOnly = $state(false);
  let pendingFavoriteSongIds = $state<string[]>([]);
  let selected = $state<Song | null>(null);
  let destroyed = false;
  let chipsExpanded = $state(false);
  // chipsHeight owns the chips-expanded class on this element, so the wrap
  // never flips before the bar's height pin is in place.
  let chipsScrollerEl = $state<HTMLElement | null>(null);
  let editingSong = $state<Song | null>(null);
  let confirmSignOut = $state(false);
  let confirmSignOutTimer: ReturnType<typeof setTimeout> | undefined;
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let searchFocused = $state(false);
  let narrowTopbar = $state(false);
  // Pixels the topbar is currently pushed off-screen (0 = fully visible).
  let topbarShift = $state(0);
  let topbarEl = $state<HTMLElement | null>(null);
  let topbarHeight = $state(0);
  let lastPerformed = $state<{ performanceId: string; clientRequestId: string; songId: string; ownerSubject: string } | null>(null);
  let undoTimer: ReturnType<typeof setTimeout> | undefined;

  let queueList = $state<QueueItem[]>([]);
  let queueCountsState = $state<QueueCounts>({ pending: 0, inFlight: 0, failed: 0, deadLetter: 0, authPaused: false });

  const requestedTab = $derived(page.url.searchParams.get("tab"));
  const managementTab = $derived<AdminTab | null>(
    requestedTab === "add" || requestedTab === "songs" ? requestedTab : null
  );

  onMount(() => {
    query = window.localStorage.getItem("songbook:query") ?? "";
    sortKey = (window.localStorage.getItem("songbook:sort") as SortKey | null) ?? "recentAdded";
    karaoke.load();
    const narrowQuery = window.matchMedia("(max-width: 480px)");
    narrowTopbar = narrowQuery.matches;
    const onNarrowChange = () => (narrowTopbar = narrowQuery.matches);
    narrowQuery.addEventListener("change", onNarrowChange);

    const stopOnline = onlineStatus.start();
    const stopToday = today.start();
    void auth.initialize();

    // Normalize ?tab=settings away (the old Settings tab no longer exists).
    if (page.url.searchParams.get("tab") === "settings") {
      const next = new URL(page.url);
      next.searchParams.delete("tab");
      // eslint-disable-next-line svelte/no-navigation-without-resolve -- clones page.url to update query params only
      void goto(next, { replaceState: true, noScroll: true, keepFocus: true });
    }

    async function load() {
      const cached = await readCachedPublicData();
      if (cached && !destroyed) {
        songs = cached.songs;
        catalogVersion += 1;
      }
      try {
        await refreshCatalog();
      } catch (error) {
        if (!cached) snackbar.show(error instanceof Error ? error.message : "데이터를 불러오지 못했어요.");
      }
    }
    void load();

    const unsubscribe = subscribeQueue(() => void refreshQueue());
    const revalidateSessionAndDrain = async () => {
      await auth.revalidateUser();
      await drainQueue();
    };
    const onOnline = () => void revalidateSessionAndDrain();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void revalidateSessionAndDrain();
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);

    // Slide the topbar with the scroll delta, pixel for pixel, and drive it
    // through a spring so motion stays smooth at 60/120fps. Like Safari's
    // bottom bar collapse: the bar follows the finger freely, and when the
    // scroll settles it commits to hidden or shown based on a threshold —
    // below the threshold it springs back to its previous state.
    let committedTarget: "shown" | "hidden" | null = null;
    const topbarSpring = createSpring(0, GENTLE, (value) => {
      // Ignore stale spring frames while the finger owns the bar.
      if (committedTarget) topbarShift = Math.round(value * 10) / 10;
    });
    let lastScrollY = window.scrollY;
    let pulled = 0;
    // Once the pull crosses the commit threshold the bar is handed to the
    // spring and finishes on its own. Remember which edge owns it so a scroll
    // in the opposite direction can re-attach even after the spring settles.
    const onScroll = () => {
      const current = window.scrollY;
      const height = topbarHeight || 150;
      const delta = current - lastScrollY;
      lastScrollY = current;

      if (current <= 4) {
        pulled = 0;
        committedTarget = "shown";
        topbarSpring.setTarget(0);
        return;
      }
      if (delta === 0) return;

      // Hysteresis biased toward commitment: snap shut once 15% is hidden,
      // snap open once 15% is revealed (i.e. less than 85% still hidden —
      // `pulled` counts hidden pixels). Between the two marks the bar just
      // follows the finger.
      const hideThreshold = height * 0.15;
      const showThreshold = height * 0.85;

      if (committedTarget) {
        const reversing =
          (committedTarget === "hidden" && delta < 0) || (committedTarget === "shown" && delta > 0);
        if (!reversing) return;

        topbarSpring.stop();
        pulled = Math.min(Math.max(topbarSpring.value, 0), height);
        committedTarget = null;
      }

      // Follow the finger exactly while between the two marks.
      pulled = Math.min(Math.max(pulled + delta, 0), height);
      topbarShift = pulled;

      // Hand off to the spring whenever the bar is past the mark in the
      // direction of travel. A level check, not an edge crossing, so a
      // re-attach that lands past the mark still commits instead of
      // stranding the bar on the finger. Note: settle() zeroes velocity,
      // so call it before setTarget().
      if (delta > 0 && pulled > hideThreshold) {
        committedTarget = "hidden";
        topbarSpring.settle(pulled);
        topbarSpring.setTarget(height);
      } else if (delta < 0 && pulled < showThreshold) {
        committedTarget = "shown";
        topbarSpring.settle(pulled);
        topbarSpring.setTarget(0);
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });

    // Keep the page padding in sync with the real topbar height so the
    // first song is never hidden underneath it.
    const observer = new ResizeObserver(() => {
      topbarHeight = topbarEl?.offsetHeight ?? 0;
    });
    if (topbarEl) observer.observe(topbarEl);

    void refreshQueue();
    if (onlineStatus.online) void drainQueue();

    return () => {
      destroyed = true;
      stopOnline();
      stopToday();
      unsubscribe();
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("scroll", onScroll);
      narrowQuery.removeEventListener("change", onNarrowChange);
      topbarSpring.stop();
      observer.disconnect();
    };
  });

  $effect(() => {
    const stored = window.localStorage.getItem("songbook:query") ?? "";
    if (query !== stored) window.localStorage.setItem("songbook:query", query);
  });

  $effect(() => {
    const stored = (window.localStorage.getItem("songbook:sort") as SortKey | null) ?? "recentAdded";
    if (sortKey !== stored) window.localStorage.setItem("songbook:sort", sortKey);
  });

  // The number sort follows the karaoke system: one option, whose value is
  // whichever number the catalog is currently showing.
  const numberSortKey = $derived<SortKey>(karaoke.system === "dam" ? "damNumber" : "tjNumber");
  $effect(() => {
    if ((sortKey === "tjNumber" || sortKey === "damNumber") && sortKey !== numberSortKey) sortKey = numberSortKey;
  });

  // Drain the offline queue whenever authentication is (re)established.
  $effect(() => {
    if (auth.status === "authenticated" || auth.forceUpdateToken > 0) void drainQueue();
  });

  $effect(() => {
    const subject = auth.user?.subject;
    const refreshToken = auth.forceUpdateToken;
    if ((subject ?? null) !== favoriteOwnerSubject) {
      favoriteOwnerSubject = subject ?? null;
      favoriteSongIds = [];
      pendingFavoriteSongIds = [];
      favoriteOnly = false;
      queueList = [];
      queueCountsState = { pending: 0, inFlight: 0, failed: 0, deadLetter: 0, authPaused: false };
      if (lastPerformed && lastPerformed.ownerSubject !== subject) {
        lastPerformed = null;
        if (undoTimer !== undefined) clearTimeout(undoTimer);
      }
    }
    if (!subject) {
      favoriteSongIds = [];
      favoriteOnly = false;
    } else {
      void refreshFavorites(subject, refreshToken);
      void refreshQueue();
    }
  });

  // DAM mode hides songs DAM has no number for; they cannot be sung there.
  const visibleSongs = $derived(
    sortSongs(searchSongs(filterSongs(songs, { ...filters, hasTjNumber: karaoke.system === "tj" || undefined, hasDamNumber: karaoke.system === "dam" || undefined }), query), sortKey)
      .filter((song) => !favoriteOnly || favoriteSongIds.includes(song.id))
  );

  // Briefly fade the list out and back in whenever the visible set changes
  // order or membership, instead of animating each card's position.
  const listSignature = $derived(visibleSongs.map((song) => song.id).join(","));
  let listFaded = $state(false);
  let lastSignature = "";
  $effect(() => {
    const signature = listSignature;
    if (!lastSignature) {
      lastSignature = signature;
      return;
    }
    if (signature === lastSignature) return;
    lastSignature = signature;
    listFaded = true;
    const settle = window.setTimeout(() => {
      listFaded = false;
    }, 90);
    return () => window.clearTimeout(settle);
  });
  const countries = $derived([...new Set(songs.map((song) => song.country).filter(Boolean))]);

  interface ActiveFilter {
    key: keyof SongFilters | "favorite" | `performer:${PerformerId}`;
    label: string;
  }

  const activeFilters = $derived.by((): ActiveFilter[] => {
    const list: Array<ActiveFilter | null> = [
      filters.country ? { key: "country", label: filters.country } : null,
      ...(filters.performerIds ?? []).map((id) => ({ key: `performer:${id}` as const, label: `부를 사람: ${performers[id].displayName}` })),
      filters.hasKey ? { key: "hasKey", label: "추천 키 있음" } : null,
      favoriteOnly ? { key: "favorite", label: "즐겨찾기" } : null
    ];
    return list.filter(Boolean) as ActiveFilter[];
  });

  const quickFilters: Array<{ key: PerformerId | "favorite"; label: string }> = [
    { key: "marie", label: "마리" },
    { key: "seongwook", label: "성욱" },
    { key: "yeowool", label: "여울" },
    { key: "eunhu", label: "은후" },
    { key: "favorite", label: "즐겨찾기" }
  ];

  async function refreshQueue() {
    const ownerSubject = auth.user?.subject;
    if (!ownerSubject) {
      queueList = [];
      queueCountsState = { pending: 0, inFlight: 0, failed: 0, deadLetter: 0, authPaused: false };
      return;
    }
    const snapshot = await whileSubjectCurrent(ownerSubject, () => auth.user?.subject, async () => {
      const [items, counts] = await Promise.all([queueItems(ownerSubject), queueCounts(ownerSubject)]);
      return { items, counts };
    });
    if (!snapshot) return;
    queueList = snapshot.items;
    queueCountsState = snapshot.counts;
  }

  async function refreshFavorites(subject: string, _refreshToken: number) {
    try {
      await auth.requireValidCredential(subject);
      const result = await fetchFavoriteSongIds(subject);
      if (result.ownerSubject !== subject) throw new Error("즐겨찾기 계정이 일치하지 않아요.");
      if (auth.user?.subject === subject) favoriteSongIds = result.songIds;
    } catch (error) {
      if (auth.user?.subject === subject) favoriteSongIds = [];
      if (!(error instanceof AuthRequiredError)) snackbar.show(error instanceof Error ? error.message : "즐겨찾기를 불러오지 못했어요.");
    }
  }

  async function drainQueue() {
    await drainOfflineQueue(auth.user ? { auth, ownerSubject: auth.user.subject, onChange: () => void refreshQueue() } : { onChange: () => void refreshQueue() });
    await refreshQueue();
  }

  async function retryQueuedItem(id: string) {
    const ownerSubject = auth.user?.subject;
    if (!ownerSubject || !(await retryQueueItem(id, ownerSubject))) {
      await refreshQueue();
      return;
    }
    await drainQueue();
    snackbar.show("동기화를 다시 시도할게요.");
  }

  async function discardQueuedItem(id: string) {
    const ownerSubject = auth.user?.subject;
    if (!ownerSubject || !(await discardQueueItem(id, ownerSubject))) {
      await refreshQueue();
      return;
    }
    await refreshQueue();
    snackbar.show("실패한 기록을 버렸어요.");
  }

  const queueTotal = $derived(
    queueCountsState.pending + queueCountsState.inFlight + queueCountsState.failed + queueCountsState.deadLetter
  );

  function scheduleUndoExpiry() {
    if (undoTimer !== undefined) clearTimeout(undoTimer);
    undoTimer = setTimeout(() => {
      lastPerformed = null;
    }, 8000);
  }

  async function performSong(song: Song, clientRequestId: string, performedAt: string, ownerSubject: string) {
    const result = await whileSubjectCurrent(ownerSubject, () => auth.user?.subject, () =>
      createPerformance(song.id, clientRequestId, ownerSubject, performedAt)
    );
    if (!result) return;
    const performanceId = result && typeof result === "object" && "id" in result ? String(result.id) : "";
    lastPerformed = performanceId ? { performanceId, clientRequestId, songId: song.id, ownerSubject } : null;
    if (performanceId) {
      scheduleUndoExpiry();
      snackbar.show("오늘 부른 곡으로 기록했어요.", {
        action: { label: "취소", run: () => undoLastPerformance() }
      });
    } else {
      snackbar.show("오늘 부른 곡으로 기록했어요.");
    }
  }

  async function markPerformed(song: Song) {
    if (!auth.user) {
      snackbar.show("기록하려면 로그인이 필요해요.");
      return;
    }
    selected = null;
    const clientRequestId = crypto.randomUUID();
    const performedAt = new Date().toISOString();
    const ownerSubject = auth.user.subject;
    dropInflightReloads();
    songs = songs.map((item) =>
      item.id === song.id
        ? { ...item, performanceCount: item.performanceCount + 1, lastPerformedAt: performedAt, lastPerformedByName: auth.user?.displayName ?? "" }
        : item
    );

    if (!onlineStatus.online) {
      await enqueuePerformanceCreate(song.id, ownerSubject, clientRequestId, performedAt);
      snackbar.show("오프라인이라 큐에 저장했어요. 온라인 복귀 후 자동 동기화돼요.");
      return;
    }

    try {
      const current = await auth.requireValidCredential(ownerSubject);
      await performSong(song, clientRequestId, performedAt, current.subject);
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        dropInflightReloads();
        songs = songs.map((item) =>
          item.id === song.id
            ? { ...item, performanceCount: Math.max(0, (item.performanceCount ?? 0) - 1) }
            : item
        );
        await enqueuePerformanceCreate(song.id, ownerSubject, clientRequestId, performedAt);
        snackbar.show("기록하려면 로그인이 필요해요.");
        return;
      }
      await enqueuePerformanceCreate(song.id, ownerSubject, clientRequestId, performedAt);
      await markQueueItemFailed(clientRequestId, error, classifyQueueError(error));
      snackbar.show("기록에 실패해서 큐에 저장했어요.");
    }
  }

  async function undoLastPerformance() {
    const target = lastPerformed;
    if (!target) {
      snackbar.show("취소할 기록이 없어요.");
      return;
    }
    if (!auth.user || auth.user.subject !== target.ownerSubject) {
      lastPerformed = null;
      if (undoTimer !== undefined) clearTimeout(undoTimer);
      snackbar.show("취소하려면 로그인이 필요해요.");
      return;
    }
    lastPerformed = null;
    if (undoTimer !== undefined) clearTimeout(undoTimer);
    dropInflightReloads();
    songs = songs.map((item) =>
      item.id === target.songId
        ? { ...item, performanceCount: Math.max(0, (item.performanceCount ?? 0) - 1), lastPerformedAt: "", lastPerformedByName: "" }
        : item
    );
    const cancellationRequestId = crypto.randomUUID();
    const ownerSubject = target.ownerSubject;
    if (!onlineStatus.online) {
      await enqueuePerformanceCancel(target.songId, target.performanceId, ownerSubject, cancellationRequestId);
      snackbar.show("오프라인이라 취소는 큐에 저장했어요.");
      return;
    }
    try {
      const current = await auth.requireValidCredential(ownerSubject);
      const result = await cancelPerformanceOrQueue(target.songId, target.performanceId, current.subject, cancellationRequestId);
      snackbar.show(result.queued ? "취소에 실패해서 큐에 저장했어요." : "방금 기록한 곡을 취소했어요.");
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        const queued = await enqueuePerformanceCancel(target.songId, target.performanceId, ownerSubject, cancellationRequestId);
        await markQueueItemFailed(queued.id, new Error("로그인 후 다시 시도할 수 있어요."), "auth");
        snackbar.show("취소하려면 로그인이 필요해요.");
        return;
      }
      snackbar.show(error instanceof Error ? error.message : "취소에 실패했어요.");
    }
  }

  async function loginWithGoogle() {
    try {
      await auth.loginWithGoogleButton();
      snackbar.show("로그인됐어요.");
    } catch (error) {
      snackbar.show(error instanceof Error ? error.message : "로그인하지 못했어요.");
    }
  }

  // While one pill is active the pills beside it merge into a single pill
  // that cancels it: searching merges the mode chip into the account pill,
  // and confirming sign-out merges the search pill into the mode chip.
  const searching = $derived(searchFocused || query.length > 0);
  const mergeLeft = $derived(confirmSignOut);
  const mergeRight = $derived(searching && !confirmSignOut);

  function cancelSearch() {
    query = "";
    searchInputEl?.blur();
  }

  function cancelSignOut() {
    clearTimeout(confirmSignOutTimer);
    confirmSignOut = false;
  }

  // Pressing a merged pill would blur the search box before the click lands,
  // un-merging it, so the click would act as the pill's normal action instead
  // of cancel. Keep focus where it is; cancelSearch blurs on purpose.
  function keepSearchFocus(event: MouseEvent) {
    if (mergeRight) event.preventDefault();
  }

  function onModeClick() {
    if (mergeLeft) cancelSignOut();
    else if (mergeRight) cancelSearch();
    else karaoke.toggle();
  }

  function onAccountClick() {
    if (mergeRight) {
      cancelSearch();
      return;
    }
    if (!auth.user) {
      void loginWithGoogle();
      return;
    }
    if (!confirmSignOut) {
      confirmSignOut = true;
      confirmSignOutTimer = setTimeout(() => {
        confirmSignOut = false;
      }, 3000);
      return;
    }
    cancelSignOut();
    auth.signOut();
    snackbar.show("로그아웃했어요.");
  }

  function openManagement(tab: AdminTab, song: Song | null = null) {
    editingSong = tab === "add" ? song : null;
    const next = new URL(page.url);
    next.searchParams.set("tab", tab);
    // eslint-disable-next-line svelte/no-navigation-without-resolve -- clones page.url to update query params only
    void goto(next, { noScroll: true, keepFocus: true });
  }

  function closeManagement() {
    editingSong = null;
    const next = new URL(page.url);
    next.searchParams.delete("tab");
    // eslint-disable-next-line svelte/no-navigation-without-resolve -- clones page.url to update query params only
    void goto(next, { replaceState: true, noScroll: true, keepFocus: true });
  }

  // Reloads can overlap, as when several added songs each wait for their
  // country; an answer older than the newest one already applied is dropped,
  // and so is one that was in flight when a local change to the list landed.
  let catalogRequest = 0;
  let catalogApplied = 0;
  function dropInflightReloads() {
    catalogApplied = ++catalogRequest;
  }
  async function refreshCatalog(): Promise<boolean> {
    const request = ++catalogRequest;
    const data = await fetchPublicData();
    if (destroyed || request < catalogApplied) return false;
    catalogApplied = request;
    songs = data.songs;
    if (selected) selected = songs.find((song) => song.id === selected?.id) ?? selected;
    catalogVersion += 1;
    await saveCachedPublicData(data);
    return true;
  }

  // A song added from TJ or DAM comes back without a country, and the server
  // fills it in moments later. Reload the catalog until it shows up, so the
  // list shows the country.
  async function awaitCountryFill(songId: string) {
    for (const delay of COUNTRY_FILL_POLL_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (destroyed) return;
      // A reload dropped for a local save is asked again, so the last poll
      // still counts.
      try {
        if (!(await refreshCatalog()) && !destroyed) await refreshCatalog();
      } catch { continue; }
      if (songs.find((song) => song.id === songId)?.country !== "") return;
    }
  }

  function onSongSaved(saved: Song) {
    dropInflightReloads();
    songs = songs.some((song) => song.id === saved.id)
      ? songs.map((song) => (song.id === saved.id ? saved : song))
      : [saved, ...songs];
    catalogVersion += 1;
    if (!saved.country) void awaitCountryFill(saved.id);
  }

  function onSongDeleted(deletedId: string) {
    dropInflightReloads();
    songs = songs.filter((song) => song.id !== deletedId);
    if (selected?.id === deletedId) selected = null;
    if (editingSong?.id === deletedId) closeManagement();
    catalogVersion += 1;
  }

  function togglePerformerFilter(id: PerformerId) {
    const current = filters.performerIds ?? [];
    const next = current.includes(id) ? current.filter((value) => value !== id) : [...current, id];
    filters = { ...filters, performerIds: next.length ? next : undefined };
  }

  function toggleBooleanFilter(key: "hasKey") {
    filters = { ...filters, [key]: filters[key] ? undefined : true };
  }

  function selectSingleFilter(key: "country", value: string) {
    filters = { ...filters, [key]: value || undefined };
  }

  function removeFilter(key: ActiveFilter["key"]) {
    if (key.startsWith("performer:")) {
      const id = key.replace("performer:", "") as PerformerId;
      togglePerformerFilter(id);
      return;
    }
    if (key === "favorite") {
      favoriteOnly = false;
      return;
    }
    filters = { ...filters, [key]: undefined };
  }

  async function toggleFavoriteFilter() {
    try {
      await auth.requireValidCredential(auth.user?.subject);
      favoriteOnly = !favoriteOnly;
    } catch (error) {
      snackbar.show(error instanceof AuthRequiredError ? "즐겨찾기를 보려면 로그인이 필요해요." : error instanceof Error ? error.message : "즐겨찾기를 열지 못했어요.");
    }
  }

  async function handleFavorite(song: Song) {
    if (pendingFavoriteSongIds.includes(song.id)) return;
    let ownerSubject: string;
    try {
      ownerSubject = (await auth.requireValidCredential(auth.user?.subject)).subject;
    } catch (error) {
      snackbar.show(error instanceof AuthRequiredError ? "즐겨찾기를 쓰려면 로그인이 필요해요." : error instanceof Error ? error.message : "로그인이 필요해요.");
      return;
    }
    const wasFavorite = favoriteSongIds.includes(song.id);
    const favorite = !wasFavorite;
    favoriteSongIds = favorite ? [...favoriteSongIds, song.id] : favoriteSongIds.filter((id) => id !== song.id);
    pendingFavoriteSongIds = [...pendingFavoriteSongIds, song.id];
    try {
      const result = await setSongFavorite(song.id, favorite, crypto.randomUUID(), ownerSubject);
      if (result.ownerSubject !== ownerSubject) throw new Error("즐겨찾기 계정이 일치하지 않아요.");
      if (auth.user?.subject === ownerSubject) {
        snackbar.show(favorite ? "즐겨찾기에 추가했어요." : "즐겨찾기에서 제거했어요.");
      }
    } catch (error) {
      if (auth.user?.subject === ownerSubject) {
        favoriteSongIds = wasFavorite ? [...new Set([...favoriteSongIds, song.id])] : favoriteSongIds.filter((id) => id !== song.id);
      }
      snackbar.show(error instanceof Error ? error.message : "즐겨찾기를 바꾸지 못했어요.");
    } finally {
      pendingFavoriteSongIds = pendingFavoriteSongIds.filter((id) => id !== song.id);
    }
  }

  async function requireCredential(): Promise<string> {
    const expectedSubject = auth.user?.subject;
    if (!expectedSubject) throw new Error("로그인이 필요해요.");
    return (await auth.requireValidCredential(expectedSubject)).subject;
  }

  function managementTitle(tab: AdminTab): string {
    if (tab === "songs") return "곡 관리";
    return editingSong ? "곡 수정" : "곡 추가";
  }
</script>

<main class="app-frame" data-karaoke={karaoke.system} style:padding-top={topbarHeight ? `calc(${topbarHeight}px + env(safe-area-inset-top, 0px))` : undefined}>
  <header
    class="topbar"
    bind:this={topbarEl}
    style:transform={`translate(-50%, -${topbarShift}px)`}
  >
    <div
      class="topline"
      data-authenticated={auth.user ? "true" : undefined}
      use:mergeSpring={{ name: "--merge-left", merged: mergeLeft }}
      use:mergeSpring={{ name: "--merge-right", merged: mergeRight }}
    >
      <label class="search-box pill">
        <Search size={18} />
        <input
          bind:this={searchInputEl}
          bind:value={query}
          onfocus={() => (searchFocused = true)}
          onblur={() => (searchFocused = false)}
          placeholder={narrowTopbar ? "검색" : `곡명, 가수, ${karaoke.system === "dam" ? "DAM" : "TJ"} 번호 검색`}
        />
        {#if query}
          <button type="button" class="search-clear" aria-label="검색어 지우기" onclick={() => (query = "")}>
            <X size={16} />
          </button>
        {/if}
        {#if mergeLeft}
          <!-- Merged into the cancel pill: the whole search pill cancels sign-out. -->
          <button type="button" class="pill-cancel" aria-label="로그아웃 취소" onclick={cancelSignOut}></button>
        {/if}
      </label>
      <button
        type="button"
        class="mode-chip"
        aria-label={mergeLeft ? "로그아웃 취소" : mergeRight ? "검색 취소" : `${karaoke.system === "dam" ? "TJ" : "DAM"} 번호로 보기`}
        onmousedown={keepSearchFocus}
        onclick={onModeClick}
      >
        <span class="pill-label" use:springWidth><span>{karaoke.system === "dam" ? "DAM" : "TJ"}</span></span>
      </button>
      <button
        type="button"
        class="account-button"
        aria-label={mergeRight ? "검색 취소" : undefined}
        data-authenticated={auth.user ? "true" : undefined}
        data-confirm={confirmSignOut ? "true" : undefined}
        onmousedown={keepSearchFocus}
        onclick={onAccountClick}
      >
        {#if auth.user}<LogOut size={16} />{:else}<LogIn size={16} />{/if}
        <span class="pill-label" use:springWidth={{ collapsed: mergeRight }}>
          <span>{auth.user ? (confirmSignOut ? "로그아웃" : auth.user.displayName) : "로그인"}</span>
        </span>
      </button>
    </div>
    <div class="controls-bar" use:chipsHeight={{ expanded: chipsExpanded, scroller: chipsScrollerEl }}>
      <label class="sort-select">
        <SlidersHorizontal size={15} />
        <select bind:value={sortKey}>
          <option value="title">가나다순</option>
          <option value={numberSortKey}>{karaoke.system === "dam" ? "DAM" : "TJ"} 번호순</option>
          <option value="recentAdded">최근 추가순</option>
          <option value="recentUpdated">최근 수정순</option>
          <option value="recentPerformed">최근 부른 순</option>
          <option value="performanceCount">많이 부른 순</option>
        </select>
      </label>
      <div
        class="controls-bar-scroll"
        bind:this={chipsScrollerEl}
        role="group"
        aria-label="필터"
        use:chipStagger={chipsExpanded}
      >
        {#each quickFilters as filter (filter.key)}
          {@const pressed =
            filter.key === "favorite" ? favoriteOnly : Boolean(filters.performerIds?.includes(filter.key))}
          <button
            type="button"
            class="chip-toggle quick-chip"
            aria-pressed={pressed}
            data-selected={pressed ? "true" : undefined}
            onclick={() =>
              filter.key === "favorite" ? void toggleFavoriteFilter() : togglePerformerFilter(filter.key)}
          >
            {filter.label}
          </button>
        {/each}
        <button
          type="button"
          class="chip-toggle"
          aria-pressed={Boolean(filters.hasKey)}
          data-selected={filters.hasKey ? "true" : undefined}
          onclick={() => toggleBooleanFilter("hasKey")}
        >
          추천 키
        </button>
        {#each countries as country (country)}
          <button
            type="button"
            class="chip-toggle"
            aria-pressed={filters.country === country}
            data-selected={filters.country === country ? "true" : undefined}
            onclick={() => selectSingleFilter("country", filters.country === country ? "" : country)}
          >
            {country}
          </button>
        {/each}
      </div>
      <button
        type="button"
        class="chips-expand-button"
        aria-expanded={chipsExpanded}
        aria-label={chipsExpanded ? "필터 접기" : "필터 펼치기"}
        onclick={() => (chipsExpanded = !chipsExpanded)}
      >
        <ChevronDown size={17} />
      </button>
    </div>
    <div class="result-bar">
      <p class="result-count">{visibleSongs.length}곡</p>
      {#if activeFilters.length}
        <div class="active-filters" aria-label="활성 필터">
          {#each activeFilters as filter (filter.key)}
            <button type="button" onclick={() => removeFilter(filter.key)}>{filter.label} ×</button>
          {/each}
          <button type="button" class="clear-filters" onclick={() => { filters = {}; favoriteOnly = false; }}>모두 초기화</button>
        </div>
      {/if}
    </div>
  </header>

  {#if queueTotal}
    <section class="offline-queue-panel" aria-label="오프라인 동기화">
      <div class="offline-queue-heading">
        <strong>오프라인 동기화</strong>
        <span>
          {#if queueCountsState.pending + queueCountsState.inFlight > 0}
            대기 {queueCountsState.pending + queueCountsState.inFlight}개
          {/if}
          {#if queueCountsState.failed + queueCountsState.deadLetter > 0}
            · 확인 필요 {queueCountsState.failed + queueCountsState.deadLetter}개
          {/if}
          {#if queueCountsState.authPaused}
            · 로그인 필요
          {/if}
        </span>
      </div>
      <ul class="offline-queue-list">
        {#each queueList as item (item.id)}
          <li>
            <span>
              {item.action === "performance:create" ? "부른 기록" : "취소 기록"} ·
              {item.status === "dead-letter"
                ? "동기화 실패"
                : item.status === "failed"
                  ? "재시도 대기"
                  : item.status === "in_flight"
                    ? "동기화 중"
                    : "대기 중"}
              {#if item.errorMessage}<small>{item.errorMessage}</small>{/if}
            </span>
            {#if item.status === "failed" || item.status === "dead-letter"}
              <span class="offline-queue-actions">
                <button type="button" aria-label="동기화 다시 시도" onclick={() => void retryQueuedItem(item.id)}>다시 시도</button>
                <button type="button" aria-label="실패한 기록 버리기" onclick={() => void discardQueuedItem(item.id)}>버리기</button>
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  <section class="song-list" class:list-faded={listFaded} aria-label="곡 목록">
    {#if visibleSongs.length > 0}
      {#each visibleSongs as song (song.id)}
        <SongCard {song} system={karaoke.system} {query} favorite={favoriteSongIds.includes(song.id)} favoritePending={pendingFavoriteSongIds.includes(song.id)} onOpen={(next) => (selected = next)} onFavoriteClick={(next) => void handleFavorite(next)} />
      {/each}
    {:else}
      <div class="empty-state">
        {songs.length ? "검색 결과가 없어요." : "아직 캐시된 곡이 없어요. 한 번 온라인으로 동기화해주세요."}
      </div>
    {/if}
  </section>

  {#key `${catalogVersion}:${karaoke.system}`}
    <KaraokeOmnibar
      system={karaoke.system}
      {query}
      visible={Boolean(auth.user) || auth.status === "unknown"}
      enabled={Boolean(auth.user && onlineStatus.online)}
      subject={auth.user?.subject ?? null}
      {songs}
      {requireCredential}
      onManualAdd={() => openManagement("add")}
      onOpenExisting={(song) => (selected = song)}
      {onSongSaved}
    />
  {/key}

  <Recommendations
    system={karaoke.system}
    performerIds={query.trim() ? [] : filters.performerIds ?? []}
    visible={Boolean(auth.user) || auth.status === "unknown"}
    enabled={Boolean(auth.user && onlineStatus.online)}
    {songs}
    {requireCredential}
    onOpenExisting={(song) => (selected = song)}
    {onSongSaved}
  />

  {#if selected}
    <BottomSheet title={selected.title} onClose={() => (selected = null)}>
      {#snippet children(registerActions: (content: import("svelte").Snippet) => void)}
        {@const song = selected}
        {#if song}
          <SongDetail
            {song}
            user={auth.user}
            onPerformed={(s) => void markPerformed(s)}
            onEdit={(s) => {
              selected = null;
              openManagement("add", s);
            }}
            {registerActions}
          />
        {/if}
      {/snippet}
    </BottomSheet>
  {/if}

  {#if managementTab}
    <BottomSheet title={managementTitle(managementTab)} onClose={closeManagement}>
      {#snippet children(registerActions: (content: import("svelte").Snippet) => void)}
        {#if auth.user}
          <div class="admin-surface">
            {#if managementTab !== "add"}
              <nav class="admin-tabs" aria-label="관리 탭">
                <button type="button" aria-current={managementTab === "songs" ? "page" : undefined} onclick={() => openManagement("songs")}>곡 관리</button>
              </nav>
            {/if}
            <SongForm tab={managementTab} {songs} editSong={editingSong} {onSongSaved} {onSongDeleted} onRequestTab={(tab) => openManagement(tab)} onClose={closeManagement} {registerActions} />
          </div>
        {/if}
      {/snippet}
    </BottomSheet>
  {/if}
</main>

<Snackbar />

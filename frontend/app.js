(() => {
  const isLocalDevServer =
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1") &&
    window.location.port !== "5000";
  const API_BASE =
    window.location.protocol === "file:" || isLocalDevServer
      ? "http://localhost:5000"
      : "";

  const htmlEl = document.documentElement;
  const themeToggleBtn = document.getElementById("themeToggleBtn");
  const mobileMenuBtn = document.getElementById("mobileMenuBtn");
  const sidebarLeft = document.getElementById("sidebarLeft");
  const tocSearchInput = document.getElementById("tocSearchInput");
  const lectureListEl = document.getElementById("lectureList");

  const breadcrumbTitle = document.getElementById("breadcrumbTitle");
  const lectureBadge = document.getElementById("lectureBadge");
  const apiStatusBadge = document.getElementById("apiStatusBadge");
  const activeLectureTitle = document.getElementById("activeLectureTitle");
  const pdfFrame = document.getElementById("pdfFrame");
  const pdfMissingState = document.getElementById("pdfMissingState");
  const downloadPdfBtn = document.getElementById("downloadPdfBtn");

  const urlParams = new URLSearchParams(window.location.search);
  let activeLectureNumber = Number(urlParams.get("lecture")) || 1;
  let lectures = [];

  // Theme Toggle
  const savedTheme = localStorage.getItem("gfg_portal_theme") || "light";
  htmlEl.setAttribute("data-theme", savedTheme);
  themeToggleBtn.addEventListener("click", () => {
    const next = htmlEl.getAttribute("data-theme") === "dark" ? "light" : "dark";
    htmlEl.setAttribute("data-theme", next);
    localStorage.setItem("gfg_portal_theme", next);
  });

  // Mobile Drawer
  mobileMenuBtn.addEventListener("click", () => {
    const isOpen = sidebarLeft.classList.toggle("open");
    mobileMenuBtn.setAttribute("aria-expanded", String(isOpen));
  });

  function renderTableOfContents() {
    const query = tocSearchInput.value.trim().toLowerCase();
    const filtered = lectures.filter((l) => {
      const label = `lecture ${l.lectureNumber} ${l.title}`.toLowerCase();
      return !query || label.includes(query);
    });

    lectureListEl.innerHTML = "";
    if (filtered.length === 0) {
      lectureListEl.innerHTML =
        '<div style="padding:12px;font-size:13px;color:var(--text-muted);">No matching lectures found.</div>';
      return;
    }

    filtered.forEach((lec) => {
      const num = Number(lec.lectureNumber);
      const isActive = num === Number(activeLectureNumber);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `toc-lecture-item${isActive ? " active" : ""}`;
      btn.innerHTML = `
        <span class="lecture-num">L${num}</span>
        <div class="lecture-meta">
          <span class="lecture-name"></span>
          <span class="lecture-sub"></span>
        </div>
      `;
      btn.querySelector(".lecture-name").textContent = lec.title;
      btn.querySelector(".lecture-sub").textContent = lec.fileExists
        ? "PDF Available"
        : "PDF Pending";

      btn.addEventListener("click", () => {
        selectLecture(num);
        if (window.innerWidth <= 860) {
          sidebarLeft.classList.remove("open");
          mobileMenuBtn.setAttribute("aria-expanded", "false");
        }
      });

      lectureListEl.appendChild(btn);
    });
  }

  function selectLecture(num) {
    const lec = lectures.find((l) => Number(l.lectureNumber) === Number(num));
    if (!lec) return;
    activeLectureNumber = Number(lec.lectureNumber);

    breadcrumbTitle.textContent = `Lecture ${lec.lectureNumber}: ${lec.title}`;
    lectureBadge.textContent = `Lecture ${lec.lectureNumber}`;
    activeLectureTitle.textContent = lec.title;

    const fullPdfUrl = lec.pdfUrl.startsWith("http")
      ? lec.pdfUrl
      : `${API_BASE}${lec.pdfUrl}`;
    const downloadSep = fullPdfUrl.includes("?") ? "&" : "?";
    downloadPdfBtn.href = `${fullPdfUrl}${downloadSep}download=1`;
    downloadPdfBtn.setAttribute(
      "download",
      lec.filename || `lecture-${lec.lectureNumber}.pdf`
    );

    if (lec.fileExists) {
      pdfFrame.hidden = false;
      pdfMissingState.hidden = true;
      pdfFrame.src = `${fullPdfUrl}#toolbar=0&navpanes=0`;
      downloadPdfBtn.style.display = "inline-flex";
    } else {
      pdfFrame.hidden = true;
      pdfFrame.src = "about:blank";
      pdfMissingState.hidden = false;
      downloadPdfBtn.style.display = "none";
    }

    renderTableOfContents();
  }

  tocSearchInput.addEventListener("input", renderTableOfContents);

  async function loadLectures() {
    try {
      const res = await fetch(`${API_BASE}/api/lectures`);
      if (!res.ok) throw new Error("API error");
      const data = await res.json();
      lectures = Array.isArray(data.lectures) ? data.lectures : [];
      apiStatusBadge.textContent = "Backend Connected";
      apiStatusBadge.classList.add("green");
    } catch {
      apiStatusBadge.textContent = "Offline Preview";
      lectures = [
        {
          lectureNumber: 1,
          title: "Introduction of the Data Science",
          filename: "lecture-1-introduction-of-the-data-science.pdf",
          pdfUrl: "/uploads/lecture-1-introduction-of-the-data-science.pdf",
          fileExists: false,
        },
      ];
    }

    if (lectures.length > 0) {
      const exists = lectures.some(
        (l) => Number(l.lectureNumber) === Number(activeLectureNumber)
      );
      if (!exists) activeLectureNumber = Number(lectures[0].lectureNumber);
      selectLecture(activeLectureNumber);
    }
  }

  loadLectures();
})();

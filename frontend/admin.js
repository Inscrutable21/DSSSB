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
  const logoutBtn = document.getElementById("logoutBtn");
  const loginGate = document.getElementById("loginGate");
  const adminDashboard = document.getElementById("adminDashboard");
  const adminLoginForm = document.getElementById("adminLoginForm");
  const loginUsername = document.getElementById("loginUsername");
  const loginPassword = document.getElementById("loginPassword");
  const loginError = document.getElementById("loginError");
  const loginSubmitBtn = document.getElementById("loginSubmitBtn");

  const adminUploadForm = document.getElementById("adminUploadForm");
  const lectureNumberInput = document.getElementById("lectureNumberInput");
  const lectureTitleInput = document.getElementById("lectureTitleInput");
  const lecturePdfInput = document.getElementById("lecturePdfInput");
  const uploadSuccess = document.getElementById("uploadSuccess");
  const uploadError = document.getElementById("uploadError");
  const submitBtn = document.getElementById("submitBtn");
  const apiStatusBadge = document.getElementById("apiStatusBadge");
  const adminLectureTbody = document.getElementById("adminLectureTbody");

  const editModal = document.getElementById("editModal");
  const closeEditModalBtn = document.getElementById("closeEditModalBtn");
  const cancelEditBtn = document.getElementById("cancelEditBtn");
  const editLectureForm = document.getElementById("editLectureForm");
  const editOrigNumber = document.getElementById("editOrigNumber");
  const editNumberInput = document.getElementById("editNumberInput");
  const editTitleInput = document.getElementById("editTitleInput");
  const editPdfInput = document.getElementById("editPdfInput");
  const editError = document.getElementById("editError");
  const saveEditBtn = document.getElementById("saveEditBtn");

  // CSRF token kept strictly in JS memory (session JWT lives in HttpOnly cookie)
  let csrfToken = "";

  // Theme Toggle
  const savedTheme = localStorage.getItem("gfg_portal_theme") || "light";
  htmlEl.setAttribute("data-theme", savedTheme);
  themeToggleBtn.addEventListener("click", () => {
    const next = htmlEl.getAttribute("data-theme") === "dark" ? "light" : "dark";
    htmlEl.setAttribute("data-theme", next);
    localStorage.setItem("gfg_portal_theme", next);
  });

  function showLoginGate() {
    csrfToken = "";
    loginGate.hidden = false;
    adminDashboard.hidden = true;
    logoutBtn.hidden = true;
  }

  function showDashboard() {
    loginGate.hidden = true;
    adminDashboard.hidden = false;
    logoutBtn.hidden = false;
    loadLectures();
  }

  async function verifySession() {
    try {
      const res = await fetch(`${API_BASE}/api/admin/verify`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Unauthenticated");
      const data = await res.json();
      csrfToken = data.csrfToken || "";
      showDashboard();
    } catch {
      showLoginGate();
    }
  }

  adminLoginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    loginError.hidden = true;
    loginSubmitBtn.disabled = true;
    loginSubmitBtn.textContent = "Verifying...";

    try {
      const res = await fetch(`${API_BASE}/api/admin/login`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: loginUsername.value.trim(),
          password: loginPassword.value,
        }),
      });
      const rawText = await res.text();
      let data = {};
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new Error(
          res.status === 404
            ? "Login endpoint not found. Please restart the backend server (cd backend && npm start)."
            : rawText || `Server error (${res.status})`
        );
      }
      if (!res.ok) {
        throw new Error(data.error || "Invalid credentials");
      }
      csrfToken = data.csrfToken || "";
      adminLoginForm.reset();
      showDashboard();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.hidden = false;
    } finally {
      loginSubmitBtn.disabled = false;
      loginSubmitBtn.textContent = "Sign In to Admin Panel";
    }
  });

  logoutBtn.addEventListener("click", async () => {
    try {
      await fetch(`${API_BASE}/api/admin/logout`, {
        method: "POST",
        credentials: "include",
        headers: { "X-CSRF-Token": csrfToken },
      });
    } finally {
      showLoginGate();
    }
  });

  let currentLectures = [];

  async function loadLectures() {
    try {
      const res = await fetch(`${API_BASE}/api/lectures`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("API error");
      const data = await res.json();
      const lectures = Array.isArray(data.lectures) ? data.lectures : [];
      currentLectures = lectures;

      apiStatusBadge.textContent = "Backend Connected";
      apiStatusBadge.classList.add("green");

      // Auto-suggest next lecture number so new uploads don't overwrite existing ones
      const hasPendingL1 = lectures.some(
        (l) => Number(l.lectureNumber) === 1 && !l.fileExists
      );
      if (hasPendingL1) {
        lectureNumberInput.value = 1;
      } else {
        const maxNum = lectures.reduce(
          (max, l) => Math.max(max, Number(l.lectureNumber) || 0),
          0
        );
        lectureNumberInput.value = maxNum + 1;
      }

      renderTable(lectures);
    } catch {
      apiStatusBadge.textContent = "Backend Offline";
      adminLectureTbody.innerHTML = `
        <tr>
          <td colspan="4" style="color:#dc2626;">
            Could not connect to backend API. Start it with <code>cd backend && npm start</code>.
          </td>
        </tr>
      `;
    }
  }

  function renderTable(lectures) {
    adminLectureTbody.innerHTML = "";
    if (lectures.length === 0) {
      adminLectureTbody.innerHTML =
        '<tr><td colspan="4">No lectures uploaded yet.</td></tr>';
      return;
    }

    lectures.forEach((lec) => {
      const tr = document.createElement("tr");
      const statusHtml = lec.fileExists
        ? '<span class="gfg-badge green">PDF Uploaded</span>'
        : '<span class="gfg-badge">Pending PDF</span>';

      tr.innerHTML = `
        <td><strong>L${lec.lectureNumber}</strong></td>
        <td class="title-cell"></td>
        <td>${statusHtml}</td>
        <td class="actions-cell">
          <a class="btn btn-outline btn-sm" href="index.html?lecture=${lec.lectureNumber}">View</a>
          <button type="button" class="btn btn-outline btn-sm edit-btn">Edit</button>
          <button type="button" class="btn btn-danger btn-sm delete-btn">Delete</button>
        </td>
      `;
      tr.querySelector(".title-cell").textContent = lec.title;

      tr.querySelector(".edit-btn").addEventListener("click", () => {
        openEditModal(lec);
      });

      tr.querySelector(".delete-btn").addEventListener("click", async () => {
        if (!confirm(`Delete Lecture ${lec.lectureNumber}: ${lec.title}?`)) return;
        try {
          const res = await fetch(
            `${API_BASE}/api/lectures/${lec.lectureNumber}`,
            {
              method: "DELETE",
              credentials: "include",
              headers: { "X-CSRF-Token": csrfToken },
            }
          );
          if (res.status === 401 || res.status === 403) {
            showLoginGate();
            return;
          }
          if (!res.ok) throw new Error("Failed to delete lecture");
          await loadLectures();
        } catch (err) {
          alert(err.message);
        }
      });

      adminLectureTbody.appendChild(tr);
    });
  }

  adminUploadForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    uploadSuccess.hidden = true;
    uploadError.hidden = true;

    const file = lecturePdfInput.files[0];
    if (!file) return;

    const targetNum = Number(lectureNumberInput.value);
    const existing = currentLectures.find(
      (l) => Number(l.lectureNumber) === targetNum && l.fileExists
    );
    let replaceConfirmed = false;
    if (existing) {
      replaceConfirmed = confirm(
        `Lecture ${targetNum} ("${existing.title}") already exists. Do you want to replace it? Click Cancel to use a new lecture number.`
      );
      if (!replaceConfirmed) return;
    }

    const formData = new FormData();
    formData.append("lectureNumber", targetNum);
    formData.append("title", lectureTitleInput.value.trim());
    formData.append("replace", replaceConfirmed ? "true" : "false");
    formData.append("pdf", file);

    submitBtn.disabled = true;
    submitBtn.textContent = "Uploading...";

    try {
      const res = await fetch(`${API_BASE}/api/lectures`, {
        method: "POST",
        credentials: "include",
        headers: { "X-CSRF-Token": csrfToken },
        body: formData,
      });
      if (res.status === 401 || res.status === 403) {
        showLoginGate();
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Upload failed");
      }

      uploadSuccess.textContent = data.message || "Lecture uploaded successfully!";
      uploadSuccess.hidden = false;
      adminUploadForm.reset();
      lectureNumberInput.value = Number(data.lecture.lectureNumber) + 1;
      await loadLectures();
    } catch (err) {
      uploadError.textContent = err.message;
      uploadError.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Upload Lecture PDF";
    }
  });

  function openEditModal(lec) {
    editError.hidden = true;
    editOrigNumber.value = lec.lectureNumber;
    editNumberInput.value = lec.lectureNumber;
    editTitleInput.value = lec.title;
    editPdfInput.value = "";
    editModal.hidden = false;
  }

  function closeEditModal() {
    editModal.hidden = true;
  }

  closeEditModalBtn.addEventListener("click", closeEditModal);
  cancelEditBtn.addEventListener("click", closeEditModal);
  editModal.addEventListener("click", (e) => {
    if (e.target === editModal) closeEditModal();
  });

  editLectureForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    editError.hidden = true;
    saveEditBtn.disabled = true;
    saveEditBtn.textContent = "Saving...";

    const origNum = Number(editOrigNumber.value);
    const newNum = Number(editNumberInput.value);
    const newTitle = editTitleInput.value.trim();
    const newPdfFile = editPdfInput.files[0];

    try {
      // 1. Update lectureNumber / title via PATCH
      const patchRes = await fetch(`${API_BASE}/api/lectures/${origNum}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          newLectureNumber: newNum,
          title: newTitle,
        }),
      });
      if (patchRes.status === 401 || patchRes.status === 403) {
        closeEditModal();
        showLoginGate();
        return;
      }
      const patchData = await patchRes.json();
      if (!patchRes.ok) {
        throw new Error(patchData.error || "Failed to update lecture");
      }

      // 2. If a replacement PDF was selected, upload it via PUT
      if (newPdfFile) {
        const formData = new FormData();
        formData.append("lectureNumber", newNum);
        formData.append("title", newTitle);
        formData.append("pdf", newPdfFile);

        const putRes = await fetch(`${API_BASE}/api/lectures`, {
          method: "PUT",
          credentials: "include",
          headers: { "X-CSRF-Token": csrfToken },
          body: formData,
        });
        const putData = await putRes.json();
        if (!putRes.ok) {
          throw new Error(putData.error || "Failed to replace PDF");
        }
      }

      closeEditModal();
      uploadSuccess.textContent = `Lecture ${newNum} updated successfully!`;
      uploadSuccess.hidden = false;
      await loadLectures();
    } catch (err) {
      editError.textContent = err.message;
      editError.hidden = false;
    } finally {
      saveEditBtn.disabled = false;
      saveEditBtn.textContent = "Save Changes";
    }
  });

  verifySession();
})();

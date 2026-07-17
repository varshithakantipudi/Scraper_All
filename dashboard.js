const SECRET_TOKEN = "MySuperSecretPassword123";

document.addEventListener('DOMContentLoaded', async function () {
    const startBtn = document.getElementById('startBtn');
    const scriptUrlInput = document.getElementById('scriptUrlInput');
    const status = document.getElementById('status');
    const lastRunText = document.getElementById('lastRunText');

    // Retrieve saved configurations on load
    const storedData = await chrome.storage.local.get(['savedUrl', 'lastRunTime']);
    if (storedData.savedUrl) {
        scriptUrlInput.value = storedData.savedUrl;
    }
    if (storedData.lastRunTime) {
        lastRunText.innerText = `Last Run: ${storedData.lastRunTime}`;
    }

    // Auto-trigger automation loop if woke up by background alarms
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('auto') === 'true') {
        if (scriptUrlInput.value.trim() !== "") {
            status.innerText = "Morning Alarm Triggered! Running automation engine...";
            setTimeout(() => startBtn.click(), 1500);
        } else {
            status.innerText = "Auto-run configuration mismatch: No endpoints saved.";
        }
    }

    startBtn.addEventListener('click', async () => {
        const rawInput = scriptUrlInput.value.trim();
        if (!rawInput) {
            alert("Please enter at least one valid Google Apps Script Web App URL!");
            return;
        }

        // Cache the raw input text string for future executions
        chrome.storage.local.set({ savedUrl: rawInput });
        
        // Split input by comma and clean up whitespace spaces to handle multiple sheets cleanly
        const webAppUrls = rawInput.split(',').map(url => url.trim()).filter(url => url.startsWith("https://script.google.com"));

        if (webAppUrls.length === 0) {
            alert("No valid Google Apps Script URLs found. Please check your links!");
            resetButton();
            return;
        }

        startBtn.disabled = true;
        startBtn.style.backgroundColor = "#ccc";

        // --- MASTER LOOP: ITERATE THROUGH EACH SPREADSHEET FILE ---
        for (let u = 0; u < webAppUrls.length; u++) {
            const currentWebAppUrl = webAppUrls[u];
            const sheetNumberDisplay = `[Sheet ${u + 1}/${webAppUrls.length}]`;
            
            status.innerText = `${sheetNumberDisplay} Discovering active brands...`;

            try {
                // 1. DYNAMICALLY FETCH ALL TABS FOR THE CURRENT SHEET FILE
                const tabsResponse = await fetch(currentWebAppUrl, {
                    method: "POST",
                    mode: "cors",
                    headers: { "Content-Type": "text/plain" },
                    body: JSON.stringify({ token: SECRET_TOKEN, action: "getTabs" })
                });
                const tabsResult = await tabsResponse.json();
                
                if (tabsResult.status !== "success") {
                    status.innerText = `${sheetNumberDisplay} Failed to sync index: ${tabsResult.message}`;
                    continue; 
                }

                const brandTabsToProcess = tabsResult.tabs;

                // 2. ITERATE OVER ALL DISCOVERED TABS FOR THIS SPECIFIC SPREADSHEET FILE
                for (const tab of brandTabsToProcess) {
                    status.innerText = `${sheetNumberDisplay} Analyzing structure for: ${tab}...`;

                    const response = await fetch(currentWebAppUrl, {
                        method: "POST",
                        mode: "cors",
                        headers: { "Content-Type": "text/plain" },
                        body: JSON.stringify({ token: SECRET_TOKEN, action: "read", tabName: tab })
                    });
                    
                    const resData = await response.json();
                    
                    if (resData.status === "skipped") {
                        console.log(`Skipped tab [${tab}]: Not a structured scraping template.`);
                        continue; 
                    }

                    if (resData.status !== "success") {
                        status.innerText = `${sheetNumberDisplay} Read Error [${tab}]: ${resData.message}`;
                        resetButton();
                        return;
                    }

                    const rows = resData.data;
                    if (!rows || rows.length === 0) continue; 

                    const updates = [];
                    const CONCURRENT_BATCH_SIZE = 10; 

                    for (let i = 0; i < rows.length; i += CONCURRENT_BATCH_SIZE) {
                        const currentChunk = rows.slice(i, i + CONCURRENT_BATCH_SIZE);
                        status.innerText = `${sheetNumberDisplay} ${tab}: Rows ${i + 1}-${Math.min(i + CONCURRENT_BATCH_SIZE, rows.length)} of ${rows.length}...`;

                        await Promise.all(currentChunk.map(async (row) => {
                            const id = row.id;
                            if (!id) return;

                            const platformStr = String(row.platform).trim().toLowerCase();
                            let url = "";

                            // Determine Target URL based on Platform
                            if (platformStr === 'amazon') {
                                url = `https://www.amazon.in/dp/${id}?th=1`;
                            } else if (platformStr === 'shopsy') {
                                url = `https://www.shopsy.in/product/p/item?pid=${id}`;
                            } else {
                                // Default fallback to Flipkart
                                url = `https://www.flipkart.com/product/p/item?pid=${id}`;
                            }

                            let price = "N/A";
                            let seller = "N/A"; 

                            try {
                                const pageResponse = await fetch(url);
                                const text = await pageResponse.text();
                                const parser = new DOMParser();
                                const doc = parser.parseFromString(text, 'text/html');

                                // --- AMAZON LOGIC ---
                                if (platformStr === 'amazon') {
                                    const availabilityEl = doc.querySelector('#availability');
                                    const availabilityText = availabilityEl ? availabilityEl.textContent.toLowerCase() : "";
                                    
                                    if (availabilityText.includes("currently unavailable") || availabilityText.includes("out of stock")) {
                                        price = "N/A"; 
                                        seller = "N/A"; 
                                    } else {
                                        const mainProductBox = doc.querySelector('#apex_desktop, #centerCol, #main_content');
                                        if (mainProductBox) {
                                            const amazonSelectors = ['.priceblock_vat_inc_price .a-offscreen', '#corePrice_feature_div .a-offscreen', '.priceToPay .a-offscreen', 'span.a-price-whole'];
                                            for (let selector of amazonSelectors) {
                                                const el = mainProductBox.querySelector(selector);
                                                if (el && el.textContent.trim()) {
                                                    price = el.textContent.trim();
                                                    break; 
                                                }
                                            }
                                        }
                                        
                                        const amazonSellerSelectors = [
                                            '#sellerProfileTriggerId', 
                                            'div[tabular-attribute-name="Sold by"] .tabular-buybox-text a',
                                            'div[tabular-attribute-name="Sold by"] .tabular-buybox-text span',
                                            '#tabular-buybox .tabular-buybox-text a',
                                            '#merchantInfoFeature_feature_div a[href*="seller="]', 
                                            '#merchantInfoFeature_feature_div a',
                                            '#merchant-info a[href*="seller="]',
                                            '#merchant-info a', 
                                            '#merchant-info span.a-size-small'
                                        ];
                                        
                                        // The fix: Make sure we query the entire document (doc), not just the center column
                                        for (let selector of amazonSellerSelectors) {
                                            const el = doc.querySelector(selector);
                                            if (el && el.textContent.trim()) {
                                                seller = el.textContent.trim();
                                                seller = seller.replace(/^Sold by\s*/i, '');
                                                break;
                                            }
                                        }

                                        // Widen Text Fallback scanning the whole document safely
                                        if (seller === "N/A" || !seller) {
                                            const allDivs = doc.querySelectorAll('div, span');
                                            for (let el of allDivs) {
                                                const textContext = el.textContent.replace(/\s+/g, ' ').trim(); 
                                                if (textContext.includes("Sold by")) {
                                                    const match = textContext.match(/Sold by\s+(.*?)(?:\s+and\s+|\.|$)/i);
                                                    if (match && match[1] && match[1].length < 40 && !match[1].toLowerCase().includes("amazon")) {
                                                        seller = match[1].trim();
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                } 
                                // --- SHOPSY LOGIC ---
                                else if (platformStr === 'shopsy') {
                                    const mainContainer = doc.querySelector('#container, #app') || doc.body;
                                    const visibleText = mainContainer.textContent.toLowerCase();
                                    
                                    if (visibleText.includes("sold out") || visibleText.includes("currently unavailable")) {
                                        price = "N/A";
                                        seller = "N/A";
                                    } else {
                                        // 1. Try JSON-LD Data extraction first
                                        const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
                                        for (let script of scripts) {
                                            try {
                                                const jsonData = JSON.parse(script.textContent || "");
                                                const items = Array.isArray(jsonData) ? jsonData : [jsonData];
                                                for (let item of items) {
                                                    if (item['@type'] === 'Product' && item.offers) {
                                                        let offers = Array.isArray(item.offers) ? item.offers : [item.offers];
                                                        if (offers[0] && offers[0].price && price === "N/A") price = String(offers[0].price);
                                                        if (offers[0] && offers[0].seller && offers[0].seller.name) seller = offers[0].seller.name;
                                                    }
                                                }
                                            } catch (e) {}
                                        }

                                        // 2. DOM Fallback for Price 
                                        if (price === "N/A") {
                                            const allDivs = mainContainer.querySelectorAll('div');
                                            for (let i = 0; i < allDivs.length; i++) {
                                                const txt = (allDivs[i].textContent || "").trim();
                                                if (txt === "Special Price") {
                                                    for (let j = i + 1; j < i + 4; j++) {
                                                        if (allDivs[j] && allDivs[j].textContent.includes('₹')) {
                                                            price = allDivs[j].textContent.trim();
                                                            break;
                                                        }
                                                    }
                                                    if (price !== "N/A") break;
                                                }
                                            }
                                            
                                            if (price === "N/A") {
                                                for (let el of allDivs) {
                                                    const txt = (el.textContent || "").trim();
                                                    if (/^₹\s*[0-9,]+/.test(txt)) {
                                                        price = txt; 
                                                        break; 
                                                    }
                                                }
                                            }
                                        }

                                        // 3. DOM Fallback for Seller 
                                        if (seller === "N/A" || !seller) {
                                            const sellerEl = doc.querySelector('.css-146c3p1.r-op4f77.r-ubezar.r-1kb76zh, div.css-146c3p1.r-1vgyyaa[dir="auto"]');
                                            if (sellerEl) {
                                                const potentialText = sellerEl.textContent.trim();
                                                if (potentialText.length > 0 && potentialText.length < 50 && !potentialText.includes('₹')) {
                                                    seller = potentialText;
                                                }
                                            }

                                            if (seller === "N/A" || !seller) {
                                                const allTextDivs = mainContainer.querySelectorAll('div, span, p');
                                                for (let el of allTextDivs) {
                                                    const txt = el.textContent.trim();
                                                    if (/^[Ff]ulfilled\s+[Bb]y/i.test(txt) && txt.length < 50) {
                                                        seller = txt.replace(/^[Ff]ulfilled\s+[Bb]y\s*/i, "").trim();
                                                        if (seller.includes("\n")) seller = seller.split("\n")[0].trim();
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                } 
                                // --- FLIPKART LOGIC (Default) ---
                                else {
                                    const mainContainer = doc.querySelector('#container') || doc.body;
                                    const visibleText = mainContainer.textContent.toLowerCase();
                                    const isOOSButton = Array.from(mainContainer.querySelectorAll('button')).some(btn => {
                                        const t = btn.textContent.toLowerCase();
                                        return t.includes('notify me') || t.includes('sold out');
                                    });

                                    if (visibleText.includes("currently out of stock") || visibleText.includes("currently unavailable") || isOOSButton) {
                                        price = "N/A";
                                        seller = "N/A";
                                    } else {
                                        const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
                                        for (let script of scripts) {
                                            try {
                                                const jsonData = JSON.parse(script.textContent || "");
                                                const items = Array.isArray(jsonData) ? jsonData : [jsonData];
                                                for (let item of items) {
                                                    if (item['@type'] === 'Product' && item.offers) {
                                                        let offers = Array.isArray(item.offers) ? item.offers : [item.offers];
                                                        if (offers[0] && offers[0].price && price === "N/A") price = String(offers[0].price);
                                                        if (offers[0] && offers[0].seller && offers[0].seller.name) seller = offers[0].seller.name;
                                                    }
                                                }
                                            } catch (e) {}
                                        }
                                        if (price === "N/A") {
                                            const allElements = mainContainer.querySelectorAll('div, span');
                                            for (let el of allElements) {
                                                const txt = (el.textContent || "").trim();
                                                if (/₹\s*[0-9,]+/.test(txt)) {
                                                    price = txt; 
                                                    break; 
                                                }
                                            }
                                        }
                                        if (seller === "N/A" || !seller) {
                                            const allDivs = mainContainer.querySelectorAll('div, span, p');
                                            for (let el of allDivs) {
                                                const txt = el.textContent.trim();
                                                if (/^[Ff]ulfilled\s+[Bb]y/i.test(txt) && txt.length < 50) {
                                                    seller = txt.replace(/^[Ff]ulfilled\s+[Bb]y\s*/i, "").trim();
                                                    if (seller.includes("\n")) seller = seller.split("\n")[0].trim();
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                }

                                // Final formatting cleanup for the price string
                                if (price !== "N/A" && price !== "Blocked/Error") {
                                    const cleanNumber = price.match(/[0-9,]+(\.[0-9]+)?/);
                                    price = (cleanNumber && cleanNumber[0]) ? "\u20B9 " + cleanNumber[0] : "N/A";
                                }

                            } catch (err) {
                                price = "Blocked/Error";
                                seller = "Error";
                            }

                            updates.push({ rowIndex: row.rowIndex, price: price, seller: seller });
                        }));

                        const staggerDelay = Math.floor(Math.random() * 1500) + 1000; 
                        await new Promise(r => setTimeout(r, staggerDelay));
                    }

                    if (updates.length > 0) {
                        status.innerText = `${sheetNumberDisplay} Saving ${tab} data to cloud...`;
                        const writeResponse = await fetch(currentWebAppUrl, {
                            method: "POST",
                            mode: "cors",
                            headers: { "Content-Type": "text/plain" },
                            body: JSON.stringify({ token: SECRET_TOKEN, action: "write", tabName: tab, updates: updates })
                        });
                        await writeResponse.json();
                    }
                }
            } catch (error) {
                console.error(`Error processing URL indices:`, error);
                status.innerText = `Error on sheet endpoint link: ${error.message}`;
            }
        }

        const completionTimestamp = new Date().toLocaleString();
        chrome.storage.local.set({ lastRunTime: completionTimestamp });
        lastRunText.innerText = `Last Run: ${completionTimestamp}`;
        status.innerText = "Automation completed! All sheets and brands processed.";
        resetButton();
    });

    function resetButton() {
        startBtn.disabled = false;
        startBtn.style.backgroundColor = "#fb641b";
    }
});
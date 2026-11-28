# Femify — Business Management Platform for Small Businesses

Femify is a full-stack business management and analytics platform designed to help small businesses track performance, upload operational records, and generate actionable insights.

## Features
- **Interactive Analytics Dashboard:** Visualizes business metrics and trends using Chart.js.
- **CSV Data Ingestion & AI Analysis:** Processes uploaded business records via a Python Flask backend to surface business recommendations.
- **Voice-to-order:** Listens and understands the order as verbally described by the user, available in 3 languages i.e English, hindi, gujrati.
- **AI Assistant:** Bella AI understand the business data and answers analytical questions about the business. For e.g. "What are my top selling products?", "Why is my net profit low?".

## Tech Stack
- **Backend:** Python, Flask
- **Frontend:** HTML5, CSS3, JavaScript, Chart.js

## Project Structure
femify/
├── frontend/          # Client-side HTML, CSS, JS, and Chart.js assets
├── sample_data/       # Sample business CSV files for testing
├── app.py             # Main Flask server and API endpoints
└── requirements.txt   # Python dependencies

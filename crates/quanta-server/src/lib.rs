//! Quanta Cloud server library: everything `quanta-server` is built from, exposed so the
//! integration tests can drive the real router.

pub mod auth;
pub mod backup;
pub mod config;
pub mod db;
pub mod embed;
pub mod error;
pub mod mail;
pub mod routes;
pub mod security;
pub mod service;
pub mod state;
pub mod store;
pub mod telemetry;

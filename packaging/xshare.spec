Name:           xshare
Version:        0.2.0
Release:        1%{?dist}
Summary:        Stream existing X11 windows and monitors to a web browser
License:        LicenseRef-All-Rights-Reserved
URL:            https://github.com/olivierhub/xshare
Source0:        %{name}-%{version}.tgz

BuildRequires:  gcc make pkgconf-pkg-config pam-devel
BuildRequires:  pkgconfig(x11) pkgconfig(xi) pkgconfig(xcomposite) pkgconfig(xext)
BuildRequires:  pkgconfig(xdamage) pkgconfig(xfixes) pkgconfig(xrandr) pkgconfig(xres)
BuildRequires:  pkgconfig(xrender) pkgconfig(xtst) pkgconfig(xkbcommon)
BuildRequires:  pkgconfig(libavcodec) pkgconfig(libavutil) pkgconfig(libswscale) pkgconfig(libturbojpeg)
BuildRequires:  pkgconfig(libpipewire-0.3) pkgconfig(opus)
BuildRequires:  python3 >= 3.11
BuildRequires:  python3-aiohttp python3-yarl
Requires:       python3 >= 3.11
Requires:       python3-aiohttp python3-yarl wmctrl
Recommends:     pulseaudio-utils opus systemd

%description
A single-user X11 gateway with a browser-based viewer, optional remote
input and playback audio. Includes an opt-in systemd user unit.

%prep
%autosetup

%build
%make_build xshare-capture xshare-devices xshare-pam

%install
%make_install PAM_PROFILE=fedora

%check
python3 tests/settings_test.py
python3 tests/auth_test.py
python3 server.py check-config --config packaging/config.toml

%files
%config(noreplace) %{_sysconfdir}/pam.d/xshare
%{_bindir}/xshare
%{_libexecdir}/xshare/
%{_prefix}/lib/systemd/user/xshare.service
%{_datadir}/xshare/
%doc %{_docdir}/xshare/

%changelog
* Sat Dec 26 2026 Xshare contributors - 0.2.0-1
- Support desktop password sign-in on one private HTTPS origin.

* Fri Dec 25 2026 Xshare contributors - 0.1.0-1
- Initial RPM with an opt-in systemd user unit.

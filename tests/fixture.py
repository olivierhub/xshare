"""Fake desktop windows for the isolated Xvfb integration tests."""
import sys
import tkinter as tk

root = tk.Tk(className="Drawing")
root.title("Violet canvas")
root.geometry("800x500+90+90")
canvas = tk.Canvas(root, bg="#6531bb", highlightthickness=0)
canvas.pack(fill="both", expand=True)
canvas.create_text(400, 235, fill="#ffffff", font=("Sans", 40), text="Violet canvas")
canvas.create_text(400, 300, fill="#ddd9ff", font=("Sans", 16), text="Click or type to change the color")
root.bind("<Button-1>", lambda e: canvas.configure(bg="#00bc60"))
root.bind("<KeyPress-a>", lambda e: canvas.configure(bg="#1080f0"))
root.bind("<Escape>", lambda e: canvas.configure(bg="#dc29c1"))


def copy(event):
    root.clipboard_clear()
    root.clipboard_append("Café\n☀")


root.bind("<Control-c>", copy)
root.bind("<Control-v>", lambda e: root.title(root.clipboard_get(type="UTF8_STRING")))
cover = tk.Toplevel(root, class_="Notes")
cover.title("Coral canvas")
cover.geometry("900x600+55+55")
cover.configure(bg="#dd5353")
tk.Label(cover, text="Coral canvas", fg="white", bg="#dd5353", font=("Sans", 40)).pack(expand=True)
root.after(200, cover.lift)


def command(fd, _):
    line = sys.stdin.readline().strip()
    if line == "resize":
        root.geometry("642x418+50+50")
    elif line == "minimize":
        root.iconify()
    elif line == "restore":
        root.deiconify()
    elif line == "paint":
        canvas.configure(bg="#f1bb13")
    elif line == "animate":
        def animate(i):
            canvas.configure(bg="#f1bb13" if i % 2 else "#6531bb")
            if i:
                root.after(90, animate, i - 1)
        animate(15)
    elif line == "popup":
        def popup(parent, x, y, color):
            w = tk.Toplevel(parent, bg=color)
            w.overrideredirect(True)
            w.transient(parent)
            w.geometry(f"160x100+{root.winfo_rootx()+x}+{root.winfo_rooty()+y}")
            return w
        menu = popup(root, 700, 100, "#aa1100")
        submenu = popup(menu, 820, 160, "#ff00ff")
        def choose(_):
            canvas.configure(bg="#1080f0")
            menu.destroy()
        submenu.bind("<Button-1>", choose)
    elif line == "cover":
        cover.lift()
        cover.focus_force()
    elif line == "close" or not line:
        root.destroy()


root.tk.createfilehandler(sys.stdin, tk.READABLE, command)
root.mainloop()
